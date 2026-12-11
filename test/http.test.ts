import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startApi } from './client.ts';
import type { Connection } from '../src/store.ts';

const newToken = () => randomBytes(32).toString('base64url');
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

test('protected routes validate credentials and reject tenant overrides before project queries', async (t) => {
  const checkedHashes: string[] = [];
  const userId = randomUUID();
  const orgId = randomUUID();
  const token = newToken();
  const unknownToken = newToken();
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values?: string[]) {
      assert.match(sql, /^SELECT user_id FROM auth_tokens/);
      const [hash] = values!;
      checkedHashes.push(hash);
      const rows = hash === digest(token) ? [{ user_id: userId }] : [];
      return { rows: rows as unknown as Row[] };
    },
    release() {},
  };
  const api = await startApi({ async connect() { return connection; } });
  t.after(api.close);

  const projects = `/organizations/${orgId}/projects`;
  assert.equal((await api.request(undefined, projects)).status, 401);
  assert.equal((await api.request(randomUUID(), projects)).status, 401);
  assert.equal((await api.request(unknownToken, projects)).status, 401);
  assert.equal((await api.request(token, projects, 'POST', {
    name: 'Project', organization_id: randomUUID(),
  })).status, 400);
  assert.equal((await api.request(token, `/organizations/${orgId}/members`, 'POST', {})).status, 404);
  assert.equal((await api.request(token, `${projects}/${randomUUID()}`, 'DELETE')).status, 404);
  assert.deepEqual(checkedHashes, [digest(unknownToken), digest(token)]);
});

test('organization creation rolls back on either write failure and releases its connection', async (t) => {
  const userId = randomUUID();
  const orgId = randomUUID();
  const token = newToken();

  for (const failingTable of ['organizations', 'memberships']) {
    await t.test(`${failingTable} write fails`, async (subtest) => {
      const commands: string[] = [];
      const connection: Connection = {
        async query<Row extends Record<string, unknown>>(sql: string) {
          commands.push(sql);
          if (sql.startsWith(`INSERT INTO ${failingTable}`)) throw new Error('Write failed');
          const rows = sql.startsWith('SELECT user_id FROM auth_tokens') ? [{ user_id: userId }] :
            sql.startsWith('SELECT id FROM users') ? [{ id: userId }] :
            sql.startsWith('INSERT INTO organizations') ? [{ id: orgId, name: 'Example' }] : [];
          return { rows: rows as unknown as Row[] };
        },
        release() { commands.push('release'); },
      };
      const api = await startApi({ async connect() { return connection; } });
      subtest.after(api.close);
      assert.deepEqual(await api.request(token, '/organizations', 'POST', { name: 'Example' }), {
        status: 500, body: { error: 'Internal server error' },
      });
      assert.equal(commands[2], 'BEGIN');
      assert.equal(commands.some((sql) => sql.startsWith('INSERT INTO memberships')), failingTable === 'memberships');
      assert.deepEqual(commands.slice(-2), ['ROLLBACK', 'release']);
      assert.ok(!commands.includes('COMMIT'));
    });
  }
});

test('project reads bind the organization and project together and return a generic 404 for an absent row', async (t) => {
  const userId = randomUUID();
  const orgId = randomUUID();
  const projectId = randomUUID();
  const token = newToken();
  const queries: Array<{ sql: string; values?: string[] }> = [];
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values?: string[]) {
      queries.push({ sql, values });
      const rows = sql.startsWith('SELECT user_id FROM auth_tokens') ? [{ user_id: userId }] :
        sql.startsWith('SELECT role') ? [{ role: 'member' }] : [];
      return { rows: rows as unknown as Row[] };
    },
    release() {},
  };
  const api = await startApi({ async connect() { return connection; } });
  t.after(api.close);

  assert.deepEqual(await api.request(token, `/organizations/${orgId}/projects/${projectId}`), {
    status: 404, body: { error: 'Project not found' },
  });
  assert.deepEqual(queries.find(({ sql }) => sql.startsWith('SELECT role'))?.values, [orgId, userId]);
  const projectQuery = queries.find(({ sql }) => sql.includes('FROM projects'));
  assert.match(projectQuery?.sql ?? '', /WHERE organization_id = \$1 AND id = \$2/);
  assert.deepEqual(projectQuery?.values, [orgId, projectId]);
});

test('registration and login issue a database-backed token subject to expiry and current membership', async (t) => {
  const userId = randomUUID();
  const projectPath = `/organizations/${randomUUID()}/projects`;
  const email = 'user@example.test';
  const password = 'A long test passphrase';
  let storedPassword = '';
  let storedToken = '';
  let expired = false;
  let member = true;
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values: string[] = []) {
      let rows: Record<string, unknown>[] = [];
      if (sql.startsWith('INSERT INTO users')) {
        assert.equal(values[0], email);
        if (!storedPassword) {
          storedPassword = values[1];
          rows = [{ id: userId, email }];
        }
      } else if (sql.startsWith('SELECT id, password_hash')) {
        if (values[0] === email) rows = [{ id: userId, password_hash: storedPassword }];
      } else if (sql.startsWith('INSERT INTO auth_tokens')) {
        assert.equal(values[1], userId);
        storedToken = values[0];
        rows = [{ expires_at: new Date('2030-01-01T00:00:00Z') }];
      } else if (sql.startsWith('SELECT user_id FROM auth_tokens')) {
        assert.match(sql, /expires_at > statement_timestamp\(\)/);
        if (values[0] === storedToken && !expired) rows = [{ user_id: userId }];
      } else if (sql.startsWith('SELECT role')) {
        if (member) rows = [{ role: 'member' }];
      } else {
        assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK|SELECT id, organization_id)/);
      }
      return { rows: rows as Row[] };
    },
    release() {},
  };
  const api = await startApi({ async connect() { return connection; } });
  t.after(api.close);

  assert.equal((await api.request(undefined, '/auth/register', 'POST', { email, password: 'short' })).status, 400);
  assert.equal((await api.request(undefined, '/auth/register', 'POST', { email: 'bad@example..test', password })).status, 400);
  assert.deepEqual(await api.request(undefined, '/auth/register', 'POST', { email: ' USER@example.test ', password }), {
    status: 201, body: { id: userId, email },
  });
  assert.match(storedPassword, /^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.equal((await api.request(undefined, '/auth/register', 'POST', { email, password })).status, 409);

  const invalid = { status: 401, body: { error: 'Invalid email or password' } };
  assert.deepEqual(await api.request(undefined, '/auth/login', 'POST', { email, password: 'wrong' }), invalid);
  assert.deepEqual(await api.request(undefined, '/auth/login', 'POST', { email: 'unknown@example.test', password }), invalid);
  assert.equal(storedToken, '');
  const loggedIn = await api.request<{ token: string; expires_at: string }>(undefined, '/auth/login', 'POST', { email, password });
  assert.equal(loggedIn.status, 200);
  const { token, expires_at } = loggedIn.body;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(expires_at, '2030-01-01T00:00:00.000Z');
  assert.equal(storedToken, digest(token));

  assert.equal((await api.request(token, projectPath)).status, 200);
  member = false;
  assert.equal((await api.request(token, projectPath)).status, 404);
  expired = true;
  assert.equal((await api.request(token, projectPath)).status, 401);
});

test('public auth shares two active slots and eight waiting slots', { timeout: 30_000 }, async (t) => {
  const twoActive = Promise.withResolvers<void>();
  const unblockQueries = Promise.withResolvers<void>();
  let lookups = 0;
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string) {
      assert.match(sql, /^SELECT id, password_hash/);
      if (++lookups === 2) twoActive.resolve();
      await unblockQueries.promise;
      return { rows: [] as Row[] };
    },
    release() {},
  };
  const api = await startApi({ async connect() { return connection; } });
  t.after(() => {
    unblockQueries.resolve();
    return api.close();
  });
  const credentials = { email: 'unknown@example.test', password: 'An unknown passphrase' };
  const login = () => api.request(undefined, '/auth/login', 'POST', credentials);

  const active = [login(), login()];
  await twoActive.promise;
  const waitingAndOverflow = Array.from({ length: 9 }, login);
  const busy = { status: 503, body: { error: 'Authentication is busy. Please retry.' } };
  assert.deepEqual(await Promise.race(waitingAndOverflow), busy);
  assert.deepEqual(await api.request(undefined, '/auth/register', 'POST', credentials), busy);
  assert.equal(lookups, 2);

  unblockQueries.resolve();
  const responses = await Promise.all([...active, ...waitingAndOverflow]);
  assert.equal(responses.filter(({ status }) => status === 503).length, 1);
  assert.equal(responses.filter(({ status }) => status === 401).length, 10);
  assert.equal(lookups, 10);
  assert.equal((await login()).status, 401);
});
