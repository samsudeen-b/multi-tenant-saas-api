import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startApi } from './client.ts';

const previousSchema = 'aa1a9532d13884072d6ae71b0799094bca191b15:db/schema.sql';
const sql = (path: string) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('staging gate checks fresh and upgraded schemas with the runtime role', async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a dedicated PostgreSQL test database');
  const role = `runtime_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const gate = await sql('deploy/staging-db-check.sql');
  t.after(async () => {
    try { await admin.query(`DROP ROLE IF EXISTS ${role}`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE ROLE ${role} NOLOGIN`);
  const { rows: [server] } = await admin.query<{ version: number }>(
    "SELECT current_setting('server_version_num')::int AS version",
  );
  await admin.query(`GRANT ${role} TO CURRENT_USER${server.version >= 160000 ? ' WITH SET TRUE' : ''}`);

  for (const mode of ['fresh', 'upgrade']) {
    await t.test(mode, async () => {
      const schema = `staging_${randomUUID().replaceAll('-', '')}`;
      const url = new URL(process.env.TEST_DATABASE_URL!);
      const baseOptions = [url.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean).join(' ');
      url.searchParams.set('options', baseOptions);
      const owner = new pg.Pool({ connectionString: url.href });
      url.searchParams.set('options', `${baseOptions} -c role=${role}`);
      const runtime = new pg.Pool({ connectionString: url.href });
      const api = await startApi(runtime);
      try {
        await admin.query(`CREATE SCHEMA ${schema}`);
        const initial = mode === 'fresh' ? await sql('db/schema.sql') : execFileSync('git', ['show', previousSchema], {
          cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8',
        });
        await owner.query(initial);
        await owner.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role};
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
        const { rows: [identity] } = await runtime.query('SELECT current_user AS role, session_user AS login');
        assert.equal(identity.role, role);
        assert.notEqual(identity.login, role);

        if (mode === 'upgrade') {
          await assert.rejects(runtime.query(gate), /Missing staging table organization_billing/);
          const credentials = { email: 'preserved@example.test', password: 'a staging upgrade test password' };
          assert.equal((await api.request(undefined, '/v1/auth/register', 'POST', credentials)).status, 201);
          const session = await api.request<{ token: string }>(undefined, '/v1/auth/login', 'POST', credentials);
          assert.equal(session.status, 200);
          const organization = await api.request<{ id: string }>(session.body.token, '/v1/organizations', 'POST', {
            name: 'Preserved organization',
          });
          assert.equal(organization.status, 201);

          await owner.query(await sql('db/migrations/003_organization_billing.sql'));
          await assert.rejects(runtime.query(gate), /Missing staging runtime privilege SELECT on organization_billing/);
          await owner.query(`GRANT SELECT, INSERT, UPDATE ON organization_billing TO ${role};
            GRANT SELECT, INSERT ON stripe_processed_events TO ${role}`);
          await runtime.query(gate);
          const billing = await api.request(session.body.token, `/v1/organizations/${organization.body.id}/billing`, 'GET');
          assert.deepEqual(billing, { status: 200, body: { plan: 'free', subscription_status: 'none', project_limit: 3 } });
        } else {
          await runtime.query(gate);
          await owner.query(`REVOKE INSERT ON stripe_processed_events FROM ${role}`);
          await assert.rejects(runtime.query(gate), /Missing staging runtime privilege INSERT on stripe_processed_events/);
          await owner.query(`GRANT INSERT ON stripe_processed_events TO ${role};
            ALTER TABLE organization_billing DROP COLUMN subscription_status CASCADE`);
          await assert.rejects(runtime.query(gate), /Missing staging column organization_billing.subscription_status/);
        }
      } finally {
        await api.close();
        await runtime.end();
        await owner.end();
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      }
    });
  }
});
