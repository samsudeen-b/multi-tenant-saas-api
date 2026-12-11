import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAuthRedisClient, createRedisAuthRateLimiter } from '../src/auth-rate-limit.ts';
import type { Connection } from '../src/store.ts';
import { startApi } from './client.ts';

test('Redis auth limits across API instances, expiry, and failure', { timeout: 30_000 }, async (t) => {
  const url = process.env.TEST_REDIS_URL;
  assert.ok(url, 'Set TEST_REDIS_URL to a Redis test instance');
  const clients = [createAuthRedisClient(url), createAuthRedisClient(url)];
  for (const client of clients) {
    client.on('error', (error) => t.diagnostic(String(error)));
    t.after(() => { if (client.isOpen) client.destroy(); });
  }
  await Promise.all(clients.map((client) => client.connect()));

  let authQueries = 0;
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values?: unknown[]) {
      authQueries++;
      if (sql.startsWith('SELECT id, password_hash')) return { rows: [] };
      assert.match(sql, /^INSERT INTO users/);
      assert.match(String(values?.[1]), /^scrypt-v1\$/);
      return { rows: [{ id: randomUUID(), email: values?.[0] }] as unknown as Row[] };
    },
    release() {},
  };
  const database = { async connect() { return connection; } };
  const trustedProxyIps = ['127.0.0.1'];
  const randomAddress = () => `2001:db8:${randomBytes(8).toString('hex').match(/.{4}/g)!.join(':')}::1`;
  const request = (api: Awaited<ReturnType<typeof startApi>>, path: string, address: string) => api.fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': address },
    body: JSON.stringify({ email: 'test@example.test', password: 'A Redis test passphrase' }),
  });

  await t.test('concurrent requests share each operation budget across servers and URL forms', async (t) => {
    const apis: Awaited<ReturnType<typeof startApi>>[] = [];
    for (const client of clients) {
      const api = await startApi(database, { authRateLimiter: createRedisAuthRateLimiter(client), trustedProxyIps });
      t.after(api.close);
      apis.push(api);
    }
    const address = randomAddress();
    for (const [operation, admitted, successStatus] of [['register', 5, 201], ['login', 10, 401]] as const) {
      const before = authQueries;
      const responses = await Promise.all(Array.from({ length: 12 }, (_, index) => {
        const prefix = index % 4 < 2 ? '' : '/v1';
        return request(apis[index % 2], `${prefix}/auth/${operation}`, address);
      }));
      assert.equal(responses.filter((response) => response.status === successStatus).length, admitted);
      assert.equal(authQueries - before, admitted);
      for (const response of responses) {
        if (response.status !== successStatus) {
          assert.equal(response.status, 429);
          const retryAfter = Number(response.headers.get('retry-after'));
          assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
        }
        await response.json();
      }
      for (const prefix of ['', '/v1']) {
        const limited = await request(apis[0], `${prefix}/auth/${operation}`, address);
        assert.equal(limited.status, 429);
        await limited.json();
      }
      assert.equal(authQueries - before, admitted);
      const otherAddress = await request(apis[1], `/v1/auth/${operation}`, randomAddress());
      assert.equal(otherAddress.status, successStatus);
      await otherAddress.json();
    }
  });

  await t.test('a denial preserves the original Redis expiry and the next window admits requests', async () => {
    const limiter = createRedisAuthRateLimiter(clients[0], { register: 1, login: 1, windowMs: 1000 });
    const address = randomAddress();
    assert.equal(await limiter('register', address), 0);
    const firstWait = await limiter('register', address);
    assert.ok(firstWait > 0 && firstWait <= 1000);
    await delay(80);
    const secondWait = await limiter('register', address);
    assert.ok(secondWait > 0 && secondWait < firstWait);
    await delay(secondWait + 20);
    assert.equal(await limiter('register', address), 0);
  });

  await t.test('a disconnected Redis client rejects both auth routes and recovers after reconnecting', async (t) => {
    const api = await startApi(database, { authRateLimiter: createRedisAuthRateLimiter(clients[0]), trustedProxyIps });
    t.after(api.close);
    clients[0].destroy();
    const before = authQueries;
    const address = randomAddress();
    for (const path of ['/auth/register', '/v1/auth/login']) {
      const unavailable = await request(api, path, address);
      assert.equal(unavailable.status, 503);
      assert.equal(unavailable.headers.get('retry-after'), '1');
      assert.deepEqual(await unavailable.json(), { error: 'Authentication rate limit is unavailable. Please retry.' });
    }
    assert.equal(authQueries, before);
    await clients[0].connect();
    const available = await request(api, '/v1/auth/register', address);
    assert.equal(available.status, 201);
    await available.json();
    assert.equal(authQueries, before + 1);
  });
});
