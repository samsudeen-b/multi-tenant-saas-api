import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { startApi } from './client.ts';

test('PostgreSQL schema and tenant isolation through HTTP', async (t) => {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'Set TEST_DATABASE_URL to a PostgreSQL test database');
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString });
  const database = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    try {
      await database.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await database.query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));

  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const shared = randomUUID();
  const other = randomUUID();
  await database.query(`INSERT INTO users (id, email, password_hash) VALUES
    ($1, 'a@example.test', 'fixture'), ($2, 'b@example.test', 'fixture'),
    ($3, 'shared@example.test', 'fixture'), ($4, 'other@example.test', 'fixture')`,
  [ownerA, ownerB, shared, other]);

  const api = await startApi(database, [ownerA, ownerB, shared, other]);
  t.after(api.close);
  const orgs = '/organizations';
  const createdA = await api.request<{ id: string }>(ownerA, orgs, 'POST', { name: 'Organization A' });
  const createdB = await api.request<{ id: string }>(ownerB, orgs, 'POST', { name: 'Organization B' });
  assert.equal(createdA.status, 201);
  assert.equal(createdB.status, 201);
  const orgA = createdA.body.id;
  const orgB = createdB.body.id;
  const projects = (id: string) => `${orgs}/${id}/projects`;

  async function asUser(actor: string, sql: string, values: string[]) {
    const connection = await database.connect();
    try {
      await connection.query('BEGIN');
      await connection.query("SELECT set_config('app.user_id', $1, true)", [actor]);
      await connection.query(sql, values);
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
  }

  const insertMembership = 'INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)';
  const changeRole = 'UPDATE memberships SET role = $3 WHERE organization_id = $1 AND user_id = $2';
  const removeMembership = 'DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2';

  await t.test('organization creation commits the organization and its owner together', async () => {
    const { rows } = await database.query('SELECT user_id, role FROM memberships WHERE organization_id = $1', [orgA]);
    assert.deepEqual(rows, [{ user_id: ownerA, role: 'owner' }]);
    await assert.rejects(database.query('INSERT INTO organizations (name, owner_user_id) VALUES ($1, $2)',
      ['Missing owner membership', ownerA]), { code: '23503' });
  });

  await t.test('only owners manage their own memberships and the last owner is protected', async () => {
    await asUser(ownerA, insertMembership, [orgA, shared, 'admin']);
    await asUser(ownerB, insertMembership, [orgB, shared, 'member']);
    await asUser(ownerA, insertMembership, [orgA, other, 'member']);
    await assert.rejects(asUser(shared, insertMembership, [orgA, ownerB, 'member']), { code: '42501' });
    await assert.rejects(asUser(shared, changeRole, [orgB, ownerB, 'member']), { code: '42501' });
    await assert.rejects(asUser(shared, removeMembership, [orgA, other]), { code: '42501' });
    await assert.rejects(asUser(ownerA, changeRole, [orgB, shared, 'admin']), { code: '42501' });
    await assert.rejects(asUser(ownerA, removeMembership, [orgA, ownerA]), { code: '23514' });
    await assert.rejects(asUser(ownerA, changeRole, [orgA, ownerA, 'admin']), { code: '23514' });
    await assert.rejects(asUser(ownerA, insertMembership, [orgA, ownerB, 'owner']), { code: '23505' });
    await asUser(ownerA, changeRole, [orgA, other, 'admin']);
    assert.deepEqual((await database.query('SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2',
      [orgA, other])).rows, [{ role: 'admin' }]);
    await asUser(ownerA, removeMembership, [orgA, other]);
    assert.deepEqual((await database.query('SELECT user_id FROM memberships WHERE organization_id = $1 AND role = $2',
      [orgA, 'owner'])).rows, [{ user_id: ownerA }]);
  });

  await t.test('project access checks both the active organization and the current role', async () => {
    type Project = { id: string; organization_id: string };
    const a = await api.request<Project>(shared, projects(orgA), 'POST', { name: 'Project A' });
    const b = await api.request<Project>(ownerB, projects(orgB), 'POST', { name: 'Project B' });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(a.body.organization_id, orgA);
    assert.equal(b.body.organization_id, orgB);
    assert.deepEqual(await api.request(shared, projects(orgA)), { status: 200, body: [a.body] });
    assert.deepEqual(await api.request(shared, projects(orgB)), { status: 200, body: [b.body] });
    assert.deepEqual(await api.request(shared, `${projects(orgB)}/${b.body.id}`), { status: 200, body: b.body });
    const absent = await api.request(shared, `${projects(orgA)}/${randomUUID()}`);
    assert.equal(absent.status, 404);
    assert.deepEqual(await api.request(shared, `${projects(orgA)}/${b.body.id}`), absent);
    assert.equal((await api.request(ownerA, projects(orgB))).status, 404);
    assert.equal((await api.request(ownerA, `${projects(orgB)}/${b.body.id}`)).status, 404);
    assert.equal((await api.request(ownerA, projects(orgB), 'POST', { name: 'Forbidden' })).status, 404);
    assert.equal((await api.request(shared, projects(orgB), 'POST', { name: 'Forbidden' })).status, 403);
    assert.equal((await api.request(shared, projects(orgA), 'POST', { name: 'Override', organization_id: orgB })).status, 400);
    assert.deepEqual(await api.request(shared, projects(orgA)), { status: 200, body: [a.body] });
    assert.deepEqual(await api.request(shared, projects(orgB)), { status: 200, body: [b.body] });
    await asUser(ownerB, removeMembership, [orgB, shared]);
    assert.equal((await api.request(shared, projects(orgB))).status, 404);
  });

  await t.test('a failed owner membership insert leaves neither row behind', async () => {
    await database.query(`CREATE FUNCTION reject_test_owner() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM organizations WHERE id = NEW.organization_id AND name = 'Rollback probe') THEN
          RAISE EXCEPTION 'simulated membership write failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER reject_test_owner BEFORE INSERT ON memberships
      FOR EACH ROW EXECUTE FUNCTION reject_test_owner();`);
    const counts = `SELECT (SELECT count(*) FROM organizations) AS organizations,
                           (SELECT count(*) FROM memberships) AS memberships`;
    const before = (await database.query(counts)).rows;
    assert.equal((await api.request(ownerA, orgs, 'POST', { name: 'Rollback probe' })).status, 500);
    assert.deepEqual((await database.query(counts)).rows, before);
  });
});
