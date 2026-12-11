import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const databasePassword = 'synthetic-postgres-secret';
const redisPassword = 'synthetic-redis-secret';

function configuration(port: number) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('STRIPE_')) delete env[key];
  return {
    ...env,
    PORT: '0',
    TRUSTED_PROXY_IPS: '',
    DATABASE_URL: `postgresql://staging:${databasePassword}@127.0.0.1:${port}/staging`,
    REDIS_URL: `redis://:${redisPassword}@127.0.0.1:${port}`,
  };
}

function assertRedacted(output: string) {
  assert.ok(!output.includes(databasePassword), 'PostgreSQL password leaked');
  assert.ok(!output.includes(redisPassword), 'Redis password leaked');
  assert.ok(!/\b(?:postgres(?:ql)?|rediss?):\/\//.test(output), 'Connection URL leaked');
}

test('startup keeps invalid PostgreSQL and Redis URLs out of diagnostics', () => {
  for (const [key, value] of Object.entries({
    DATABASE_URL: `postgresql://staging:${databasePassword}@[bad`,
    REDIS_URL: `redis://:${redisPassword}@[bad`,
  })) {
    assert.throws(() => execFileSync(process.execPath, [entry], {
      env: { ...configuration(1), [key]: value }, stdio: 'pipe', timeout: 5_000,
    }), (error: Error & { stderr?: Buffer; status?: number }) => {
      assert.equal(error.status, 1);
      const output = error.stderr?.toString() ?? '';
      assertRedacted(output);
      assert.equal(output.trim(), `Invalid ${key} configuration`);
      return true;
    });
  }
});

test('PostgreSQL cleanup and Redis connection failures log fixed diagnostics', { timeout: 10_000 }, async (t) => {
  const refusing = createServer((socket) => socket.destroy());
  refusing.listen(0, '127.0.0.1');
  await once(refusing, 'listening');
  t.after(() => refusing.close());
  const address = refusing.address();
  assert.ok(address && typeof address !== 'string');
  const child = spawn(process.execPath, [entry], {
    env: configuration(address.port), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  child.stdout.resume();
  const expected = ['Expired session cleanup failed', 'Auth rate limit Redis connection error'];
  let output = '';
  await new Promise<void>((resolve, reject) => {
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (expected.every((message) => output.includes(message))) resolve();
    });
    child.once('exit', () => reject(new Error('API exited before logging both connection failures')));
    t.signal.addEventListener('abort', () => reject(new Error('Connection diagnostics did not arrive')), { once: true });
  });
  assertRedacted(output);
});
