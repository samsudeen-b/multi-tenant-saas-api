import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startApi } from './client.ts';
import type { Connection } from '../src/store.ts';

test('missing and unknown credentials, a tenant override, and unsupported routes stop before database access', async (t) => {
  let opened = 0;
  const userId = randomUUID();
  const orgId = randomUUID();
  const api = await startApi({ async connect() { opened++; throw new Error('Unexpected query'); } }, [userId]);
  t.after(api.close);

  const projects = `/organizations/${orgId}/projects`;
  assert.equal((await api.request(undefined, projects)).status, 401);
  assert.equal((await api.request(randomUUID(), projects)).status, 401);
  assert.equal((await api.request(userId, projects, 'POST', {
    name: 'Project', organization_id: randomUUID(),
  })).status, 400);
  assert.equal((await api.request(userId, `/organizations/${orgId}/members`, 'POST', {})).status, 404);
  assert.equal((await api.request(userId, `${projects}/${randomUUID()}`, 'DELETE')).status, 404);
  assert.equal(opened, 0);
});

test('organization creation rolls back on either write failure and releases its connection', async (t) => {
  const userId = randomUUID();
  const orgId = randomUUID();

  for (const failingTable of ['organizations', 'memberships']) {
    await t.test(`${failingTable} write fails`, async (subtest) => {
      const commands: string[] = [];
      const connection: Connection = {
        async query<Row extends Record<string, unknown>>(sql: string) {
          commands.push(sql);
          if (sql.startsWith(`INSERT INTO ${failingTable}`)) throw new Error('Write failed');
          const rows = sql.startsWith('SELECT id FROM users') ? [{ id: userId }] :
            sql.startsWith('INSERT INTO organizations') ? [{ id: orgId, name: 'Example' }] : [];
          return { rows: rows as unknown as Row[] };
        },
        release() { commands.push('release'); },
      };
      const api = await startApi({ async connect() { return connection; } }, [userId]);
      subtest.after(api.close);
      assert.deepEqual(await api.request(userId, '/organizations', 'POST', { name: 'Example' }), {
        status: 500, body: { error: 'Internal server error' },
      });
      assert.equal(commands[0], 'BEGIN');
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
  const queries: Array<{ sql: string; values?: string[] }> = [];
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values?: string[]) {
      queries.push({ sql, values });
      const rows = sql.startsWith('SELECT role') ? [{ role: 'member' }] : [];
      return { rows: rows as unknown as Row[] };
    },
    release() {},
  };
  const api = await startApi({ async connect() { return connection; } }, [userId]);
  t.after(api.close);

  assert.deepEqual(await api.request(userId, `/organizations/${orgId}/projects/${projectId}`), {
    status: 404, body: { error: 'Project not found' },
  });
  assert.deepEqual(queries.find(({ sql }) => sql.startsWith('SELECT role'))?.values, [orgId, userId]);
  const projectQuery = queries.find(({ sql }) => sql.includes('FROM projects'));
  assert.match(projectQuery?.sql ?? '', /WHERE organization_id = \$1 AND id = \$2/);
  assert.deepEqual(projectQuery?.values, [orgId, projectId]);
});
