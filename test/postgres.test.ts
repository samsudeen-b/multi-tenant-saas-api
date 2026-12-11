import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { deleteExpiredInvitations, deleteExpiredTokens, expiredTokenBatchSize } from '../src/session-cleanup.ts';
import { createOrganization } from '../src/store.ts';
import { startApi } from './client.ts';

test('PostgreSQL authentication, schema safeguards, and tenant isolation through HTTP', async (t) => {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'Set TEST_DATABASE_URL to a PostgreSQL test database');
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString });
  const workerUrl = new URL(connectionString);
  workerUrl.searchParams.set('application_name', schema);
  const options = [workerUrl.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean).join(' ');
  workerUrl.searchParams.set('options', options);
  const database = new pg.Pool({ connectionString: workerUrl.href });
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

  const api = await startApi(database);
  t.after(api.close);
  const orgs = '/organizations';
  const password = 'A PostgreSQL test passphrase';
  const register = (email: string) => api.request<{ id: string; email: string }>(
    undefined, '/auth/register', 'POST', { email, password },
  );
  const login = (email: string, candidate = password) => api.request<{ token: string; expires_at: string }>(
    undefined, '/auth/login', 'POST', { email, password: candidate },
  );
  async function registerAndLogin(email: string) {
    const registered = await register(email);
    assert.equal(registered.status, 201);
    const loggedIn = await login(email);
    assert.equal(loggedIn.status, 200);
    return { id: registered.body.id, token: loggedIn.body.token };
  }

  await t.test('registration stores distinct salted passwords and handles simultaneous duplicate emails', async () => {
    const attempts = await Promise.all([register(' Sign-In@Example.test '), register('sign-in@example.test')]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409]);
    assert.equal(attempts.find(({ status }) => status === 201)?.body.email, 'sign-in@example.test');
    assert.equal((await register('same-password@example.test')).status, 201);
    const { rows } = await database.query('SELECT email, password_hash FROM users ORDER BY email');
    assert.deepEqual(rows.map(({ email }) => email), ['same-password@example.test', 'sign-in@example.test']);
    for (const row of rows) assert.match(row.password_hash, /^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    assert.notEqual(rows[0].password_hash.split('$')[1], rows[1].password_hash.split('$')[1]);
  });

  await t.test('login stores only digests and expires each bearer token independently', async () => {
    const email = 'sign-in@example.test';
    await database.query("INSERT INTO users (email, password_hash) VALUES ('legacy@example.test', 'bearer-only')");
    const invalid = { status: 401, body: { error: 'Invalid email or password' } };
    assert.deepEqual(await login(email, 'wrong'), invalid);
    assert.deepEqual(await login('unknown@example.test'), invalid);
    assert.deepEqual(await login('legacy@example.test', 'bearer-only'), invalid);
    assert.deepEqual((await database.query('SELECT token_hash FROM auth_tokens')).rows, []);

    const first = await login(' Sign-in@EXAMPLE.test ');
    const second = await login(email);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const { token, expires_at } = first.body;
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(second.body.token, token);
    const hash = createHash('sha256').update(token).digest('hex');
    const { rows: [session] } = await database.query(`SELECT token_hash, email, expires_at,
      expires_at BETWEEN statement_timestamp() + interval '23 hours' AND statement_timestamp() + interval '24 hours' AS valid_expiry
      FROM auth_tokens JOIN users ON users.id = auth_tokens.user_id WHERE token_hash = $1`, [hash]);
    assert.equal(session.token_hash, hash);
    assert.equal(session.email, email);
    assert.equal(session.expires_at.toISOString(), expires_at);
    assert.equal(session.valid_expiry, true);
    assert.equal((await api.request(token, orgs, 'POST', { name: 'Before expiry' })).status, 201);
    await database.query("UPDATE auth_tokens SET expires_at = statement_timestamp() - interval '1 second' WHERE token_hash = $1", [hash]);
    assert.equal((await api.request(token, orgs, 'POST', { name: 'After expiry' })).status, 401);
    assert.deepEqual((await database.query('SELECT token_hash FROM auth_tokens WHERE token_hash = $1', [hash])).rows,
      [{ token_hash: hash }]);
    assert.equal((await api.request(second.body.token, orgs, 'POST', { name: 'Independent session' })).status, 201);
  });

  await t.test('cleanup deletes at most one batch of expired tokens and keeps active sessions', async () => {
    await deleteExpiredTokens(database);
    const { rows: [user] } = await database.query('SELECT id FROM users WHERE email = $1', ['sign-in@example.test']);
    await database.query(`INSERT INTO auth_tokens (token_hash, user_id, expires_at)
      SELECT lpad(to_hex(i), 64, '0'), $1, statement_timestamp() - i * interval '1 second'
      FROM generate_series(1, $2::integer) AS i`, [user.id, expiredTokenBatchSize + 1]);
    const active = (await database.query('SELECT token_hash FROM auth_tokens WHERE expires_at > statement_timestamp()')).rows;
    assert.ok(active.length > 0);

    assert.equal(await deleteExpiredTokens(database), expiredTokenBatchSize);
    assert.deepEqual((await database.query('SELECT token_hash FROM auth_tokens WHERE expires_at <= statement_timestamp()')).rows,
      [{ token_hash: '1'.padStart(64, '0') }]);
    assert.equal(await deleteExpiredTokens(database), 1);
    assert.equal(await deleteExpiredTokens(database), 0);
    assert.deepEqual((await database.query('SELECT token_hash FROM auth_tokens')).rows, active);
  });

  await t.test('the operator command sets a password once and preserves an existing owner’s access', async () => {
    const ownerId = randomUUID();
    const email = 'legacy-owner@localhost';
    const legacyPassword = '  An updated passphrase 🎵  ';
    await database.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)',
      [ownerId, email, 'bearer-only']);
    const organization = await createOrganization(database, ownerId, 'Existing organization');
    assert.equal((await login(email, legacyPassword)).status, 401);

    const operatorDatabaseUrl = new URL(connectionString);
    operatorDatabaseUrl.searchParams.set('options', `-c search_path=${schema}`);
    async function setup(password: string) {
      const entry = fileURLToPath(new URL('../src/setup-legacy-password.ts', import.meta.url));
      const child = spawn(process.execPath, [entry, ownerId], {
        env: { ...process.env, DATABASE_URL: operatorDatabaseUrl.href },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
      child.stdin.end(`${password}\r\n`);
      const [status] = await once(child, 'close');
      assert.ok(!output.includes(password));
      return { status, output };
    }

    assert.deepEqual(await setup(legacyPassword), { status: 0, output: `Password set for user ${ownerId}.\n` });
    const replacement = 'Another valid passphrase';
    assert.deepEqual(await setup(replacement), {
      status: 1, output: 'No user with that UUID has a bearer-only password placeholder.\n',
    });
    assert.equal((await login(email, replacement)).status, 401);
    const signedIn = await login(email, legacyPassword);
    assert.equal(signedIn.status, 200);
    const projectPath = `${orgs}/${organization.id}/projects`;
    assert.equal((await api.request(signedIn.body.token, projectPath, 'POST', { name: 'Existing owner project' })).status, 201);
    assert.deepEqual((await database.query('SELECT user_id, role FROM memberships WHERE organization_id = $1',
      [organization.id])).rows, [{ user_id: ownerId, role: 'owner' }]);
    const hash = createHash('sha256').update(signedIn.body.token).digest('hex');
    assert.deepEqual((await database.query('SELECT user_id FROM auth_tokens WHERE token_hash = $1',
      [hash])).rows, [{ user_id: ownerId }]);
  });

  const { id: ownerA, token: tokenA } = await registerAndLogin('a@example.test');
  const { id: ownerB, token: tokenB } = await registerAndLogin('b@example.test');
  const { id: shared, token: sharedToken } = await registerAndLogin('shared@example.test');
  const { id: other } = await registerAndLogin('other@example.test');
  const createdA = await api.request<{ id: string }>(tokenA, orgs, 'POST', { name: 'Organization A' });
  const createdB = await api.request<{ id: string }>(tokenB, orgs, 'POST', { name: 'Organization B' });
  assert.equal(createdA.status, 201);
  assert.equal(createdB.status, 201);
  const orgA = createdA.body.id;
  const orgB = createdB.body.id;
  const projects = (id: string) => `${orgs}/${id}/projects`;
  const invitations = (id: string) => `${orgs}/${id}/invitations`;
  const members = (id: string) => `${orgs}/${id}/members`;
  const invite = (ownerToken: string, orgId: string, email: string, role: string) =>
    api.request<{ token: string; expires_at: string }>(ownerToken, invitations(orgId), 'POST', { email, role });
  const accept = (inviteeToken: string, orgId: string, token: string) =>
    api.request(inviteeToken, `${invitations(orgId)}/accept`, 'POST', { token });
  const hashInvitation = (token: string) => createHash('sha256').update(token).digest('hex');
  const unavailable = { status: 404, body: { error: 'Invitation not found' } };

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

  await t.test('versioned writes store names and descriptions at the Unicode limits', async () => {
    const name = '😀'.repeat(200);
    const description = '😀'.repeat(2_000);
    const organization = await api.request<{ id: string; name: string }>(
      tokenA, '/v1/organizations', 'POST', { name: `  ${name}  ` },
    );
    assert.equal(organization.status, 201);
    assert.equal(organization.body.name, name);

    const path = `/v1${projects(organization.body.id)}`;
    const project = await api.request<{ id: string; name: string; description: string }>(
      tokenA, path, 'POST', { name: `  ${name}  `, description },
    );
    assert.equal(project.status, 201);
    assert.equal(project.body.name, name);
    assert.equal(project.body.description, description);
    assert.deepEqual(await api.request(tokenA, `${path}/${project.body.id}`), { status: 200, body: project.body });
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
    const a = await api.request<Project>(sharedToken, projects(orgA), 'POST', { name: 'Project A' });
    const b = await api.request<Project>(tokenB, projects(orgB), 'POST', { name: 'Project B' });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(a.body.organization_id, orgA);
    assert.equal(b.body.organization_id, orgB);
    assert.deepEqual(await api.request(sharedToken, projects(orgA)), { status: 200, body: [a.body] });
    assert.deepEqual(await api.request(sharedToken, projects(orgB)), { status: 200, body: [b.body] });
    assert.deepEqual(await api.request(sharedToken, `${projects(orgB)}/${b.body.id}`), { status: 200, body: b.body });
    const absent = await api.request(sharedToken, `${projects(orgA)}/${randomUUID()}`);
    assert.equal(absent.status, 404);
    assert.deepEqual(await api.request(sharedToken, `${projects(orgA)}/${b.body.id}`), absent);
    assert.equal((await api.request(tokenA, projects(orgB))).status, 404);
    assert.equal((await api.request(tokenA, `${projects(orgB)}/${b.body.id}`)).status, 404);
    assert.equal((await api.request(tokenA, projects(orgB), 'POST', { name: 'Forbidden' })).status, 404);
    assert.equal((await api.request(sharedToken, projects(orgB), 'POST', { name: 'Forbidden' })).status, 403);
    assert.equal((await api.request(sharedToken, projects(orgA), 'POST', { name: 'Override', organization_id: orgB })).status, 400);
    assert.deepEqual(await api.request(sharedToken, projects(orgA)), { status: 200, body: [a.body] });
    assert.deepEqual(await api.request(sharedToken, projects(orgB)), { status: 200, body: [b.body] });
    await asUser(ownerA, changeRole, [orgA, shared, 'member']);
    assert.equal((await api.request(sharedToken, projects(orgA), 'POST', { name: 'After demotion' })).status, 403);
    await asUser(ownerB, removeMembership, [orgB, shared]);
    assert.equal((await api.request(sharedToken, projects(orgB))).status, 404);
    assert.equal((await api.request(sharedToken, `${projects(orgB)}/${b.body.id}`)).status, 404);
    assert.equal((await api.request(sharedToken, projects(orgB), 'POST', { name: 'After removal' })).status, 404);
    assert.deepEqual(await api.request(sharedToken, projects(orgA)), { status: 200, body: [a.body] });
  });

  await t.test('membership management enforces ownership and changes same-token access only in the requested organization', async () => {
    const email = 'managed@example.test';
    const managed = await registerAndLogin(email);
    const grantedA = await invite(tokenA, orgA, email, 'admin');
    const grantedB = await invite(tokenB, orgB, email, 'admin');
    assert.equal(grantedA.status, 201);
    assert.equal(grantedB.status, 201);
    assert.equal((await accept(managed.token, orgA, grantedA.body.token)).status, 200);
    assert.equal((await accept(managed.token, orgB, grantedB.body.token)).status, 200);

    const target = `${members(orgA)}/${managed.id}`;
    const memberRole = { role: 'member' };
    for (const [method, path, body] of [
      ['GET', members(orgA)], ['PATCH', target, memberRole], ['DELETE', target],
    ] as const) {
      assert.equal((await api.request(undefined, path, method, body)).status, 401);
      assert.equal((await api.request(managed.token, path, method, body)).status, 403);
      assert.equal((await api.request(sharedToken, path, method, body)).status, 403);
      assert.equal((await api.request(tokenB, path, method, body)).status, 404);
    }

    const membership = (organization_id: string, user_id: string, role: string) => ({ organization_id, user_id, role });
    assert.deepEqual(await api.request(tokenA, members(orgA)), {
      status: 200,
      body: [membership(orgA, ownerA, 'owner'), membership(orgA, managed.id, 'admin'), membership(orgA, shared, 'member')]
        .sort((a, b) => a.user_id.localeCompare(b.user_id)),
    });
    const owner = `${members(orgA)}/${ownerA.toUpperCase()}`;
    assert.equal((await api.request(tokenA, owner, 'PATCH', memberRole)).status, 409);
    assert.equal((await api.request(tokenA, owner, 'DELETE')).status, 409);
    assert.equal((await api.request(tokenA, target, 'PATCH', { role: 'owner' })).status, 400);
    assert.equal((await api.request(tokenA, `${members(orgA)}/${ownerB}`, 'PATCH', memberRole)).status, 404);
    assert.equal((await api.request(tokenA, `${members(orgA)}/${ownerB}`, 'DELETE')).status, 404);

    const project = await api.request<{ id: string }>(managed.token, projects(orgA), 'POST', { name: 'Before demotion' });
    assert.equal(project.status, 201);
    assert.deepEqual(await api.request(tokenA, target, 'PATCH', memberRole), {
      status: 200, body: membership(orgA, managed.id, 'member'),
    });
    assert.equal((await api.request(managed.token, projects(orgA), 'POST', { name: 'After demotion' })).status, 403);
    assert.equal((await api.request(managed.token, `${projects(orgA)}/${project.body.id}`)).status, 200);
    assert.deepEqual(await api.request(tokenA, target, 'PATCH', { role: 'admin' }), {
      status: 200, body: membership(orgA, managed.id, 'admin'),
    });
    assert.equal((await api.request(managed.token, projects(orgA), 'POST', { name: 'After promotion' })).status, 201);

    assert.deepEqual(await api.request(tokenA, target, 'DELETE'), { status: 204, body: undefined });
    assert.equal((await api.request(tokenA, target, 'PATCH', memberRole)).status, 404);
    assert.equal((await api.request(tokenA, target, 'DELETE')).status, 404);
    assert.equal((await api.request(managed.token, members(orgA))).status, 404);
    assert.equal((await api.request(managed.token, projects(orgA))).status, 404);
    assert.equal((await api.request(managed.token, `${projects(orgA)}/${project.body.id}`)).status, 404);
    assert.equal((await api.request(managed.token, projects(orgA), 'POST', { name: 'After removal' })).status, 404);
    assert.equal((await api.request(managed.token, projects(orgB), 'POST', { name: 'Still an admin' })).status, 201);
    assert.deepEqual((await database.query(
      'SELECT organization_id, user_id, role FROM memberships WHERE user_id = $1', [managed.id],
    )).rows, [membership(orgB, managed.id, 'admin')]);
    assert.deepEqual((await database.query(
      "SELECT organization_id, user_id, role FROM memberships WHERE organization_id = $1 AND role = 'owner'", [orgA],
    )).rows, [membership(orgA, ownerA, 'owner')]);
  });

  await t.test('only owners invite registered users and only the addressed account can accept in the issuing tenant', async () => {
    const email = 'invited-admin@example.test';
    const invitee = await registerAndLogin(email);
    assert.equal((await invite(tokenB, orgA, email, 'admin')).status, 404);
    assert.equal((await invite(sharedToken, orgA, email, 'admin')).status, 403);
    assert.equal((await invite(tokenA, orgA, 'unregistered@example.test', 'admin')).status, 404);
    assert.equal((await invite(tokenA, orgA, 'a@example.test', 'admin')).status, 409);
    assert.equal((await invite(tokenA, orgA, email, 'owner')).status, 400);

    const result = await invite(tokenA, orgA, ' Invited-Admin@Example.test ', 'admin');
    assert.equal(result.status, 201);
    const { token, expires_at } = result.body;
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const hash = hashInvitation(token);
    const { rows: [stored] } = await database.query(`
      SELECT token_hash, organization_id, invitee_user_id, email, role, invited_by, expires_at,
             expires_at BETWEEN clock_timestamp() + interval '23 hours' AND clock_timestamp() + interval '24 hours' AS valid_expiry
      FROM organization_invitations`);
    assert.deepEqual(stored, {
      token_hash: hash, organization_id: orgA, invitee_user_id: invitee.id, email, role: 'admin',
      invited_by: ownerA, expires_at: new Date(expires_at), valid_expiry: true,
    });

    assert.equal((await api.request(invitee.token, projects(orgA))).status, 404);
    assert.equal((await api.request(invitee.token, projects(orgA), 'POST', { name: 'Before accepting' })).status, 404);
    assert.deepEqual(await accept(tokenB, orgA, token), unavailable);
    assert.deepEqual(await accept(invitee.token, orgB, token), unavailable);
    await database.query('UPDATE users SET email = $1 WHERE id = $2', ['renamed@example.test', invitee.id]);
    assert.deepEqual(await accept(invitee.token, orgA, token), unavailable);
    await database.query('UPDATE users SET email = $1 WHERE id = $2', [email, invitee.id]);
    assert.deepEqual(await accept(invitee.token, orgA, token), {
      status: 200, body: { organization_id: orgA, user_id: invitee.id, role: 'admin' },
    });
    assert.deepEqual(await accept(invitee.token, orgA, token), unavailable);
    assert.equal((await api.request(invitee.token, projects(orgA), 'POST', { name: 'Accepted admin project' })).status, 201);
    assert.equal((await api.request(invitee.token, projects(orgB))).status, 404);
    assert.equal((await invite(invitee.token, orgA, 'b@example.test', 'member')).status, 403);
    assert.deepEqual((await database.query('SELECT token_hash FROM organization_invitations WHERE token_hash = $1', [hash])).rows, []);
  });

  await t.test('acceptance invalidates sibling invitations even if the owner later removes the membership', async () => {
    const email = 'reinvited@example.test';
    const invitee = await registerAndLogin(email);
    const first = await invite(tokenA, orgA, email, 'member');
    const sibling = await invite(tokenA, orgA, email, 'admin');
    const otherTenant = await invite(tokenB, orgB, email, 'member');
    assert.equal(first.status, 201);
    assert.equal(sibling.status, 201);
    assert.equal(otherTenant.status, 201);
    assert.deepEqual(await accept(invitee.token, orgA, first.body.token), {
      status: 200, body: { organization_id: orgA, user_id: invitee.id, role: 'member' },
    });
    assert.equal((await api.request(tokenA, `${members(orgA)}/${invitee.id}`, 'DELETE')).status, 204);
    assert.deepEqual(await accept(invitee.token, orgA, sibling.body.token), unavailable);
    assert.equal((await api.request(invitee.token, projects(orgA))).status, 404);
    assert.equal((await accept(invitee.token, orgB, otherTenant.body.token)).status, 200);
  });

  await t.test('expiry blocks redemption before cleanup and cleanup removes bounded batches', async () => {
    const email = 'expired-invitee@example.test';
    const invitee = await registerAndLogin(email);
    const expired = await invite(tokenB, orgB, email, 'member');
    const active = await invite(tokenB, orgB, email, 'member');
    assert.equal(expired.status, 201);
    assert.equal(active.status, 201);
    const expiredHash = hashInvitation(expired.body.token);
    const activeHash = hashInvitation(active.body.token);
    await database.query("UPDATE organization_invitations SET expires_at = clock_timestamp() - interval '2 days' WHERE token_hash = $1",
      [expiredHash]);
    assert.deepEqual(await accept(invitee.token, orgB, expired.body.token), unavailable);
    assert.equal((await api.request(invitee.token, projects(orgB))).status, 404);
    assert.deepEqual((await database.query('SELECT token_hash FROM organization_invitations WHERE token_hash = $1',
      [expiredHash])).rows, [{ token_hash: expiredHash }]);

    await database.query(`INSERT INTO organization_invitations
      (token_hash, organization_id, invitee_user_id, email, role, invited_by, expires_at)
      SELECT lpad(to_hex(i), 64, '0'), $1, $2, $3, 'member', $4, statement_timestamp() - i * interval '1 second'
      FROM generate_series(1, $5::integer) AS i`,
      [orgB, invitee.id, email, ownerB, expiredTokenBatchSize]);
    assert.equal(await deleteExpiredInvitations(database), expiredTokenBatchSize);
    assert.deepEqual((await database.query('SELECT token_hash FROM organization_invitations WHERE expires_at <= statement_timestamp()')).rows,
      [{ token_hash: '1'.padStart(64, '0') }]);
    assert.equal(await deleteExpiredInvitations(database), 1);
    assert.equal(await deleteExpiredInvitations(database), 0);
    assert.deepEqual((await database.query('SELECT token_hash FROM organization_invitations')).rows,
      [{ token_hash: activeHash }]);
    assert.equal((await accept(invitee.token, orgB, active.body.token)).status, 200);
  });

  await t.test('a failed membership insert rolls back the invitation claim', async () => {
    const email = 'invited-member@example.test';
    const invitee = await registerAndLogin(email);
    const valid = await invite(tokenB, orgB, email, 'member');
    assert.equal(valid.status, 201);
    await database.query(`ALTER TABLE memberships ADD CONSTRAINT reject_test_invitee CHECK (user_id <> '${invitee.id}') NOT VALID`);
    try {
      assert.equal((await accept(invitee.token, orgB, valid.body.token)).status, 500);
      assert.equal((await api.request(invitee.token, projects(orgB))).status, 404);
    } finally {
      await database.query('ALTER TABLE memberships DROP CONSTRAINT reject_test_invitee');
    }
    assert.equal((await accept(invitee.token, orgB, valid.body.token)).status, 200);
    assert.equal((await api.request(invitee.token, projects(orgB))).status, 200);
    assert.equal((await api.request(invitee.token, projects(orgB), 'POST', { name: 'Member project' })).status, 403);
  });

  await t.test('two simultaneous acceptances contend for the same recipient and commit one membership', async () => {
    const email = 'racing-invitee@example.test';
    const invitee = await registerAndLogin(email);
    const created = await invite(tokenB, orgB, email, 'member');
    assert.equal(created.status, 201);
    const { token } = created.body;
    const blocker = await database.connect();
    let attempts: Promise<Awaited<ReturnType<typeof accept>>[]> | undefined;
    let waiting = 0;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [invitee.id]);
      attempts = Promise.all([accept(invitee.token, orgB, token), accept(invitee.token, orgB, token)]);
      const deadline = Date.now() + 5_000;
      while (waiting < 2 && Date.now() < deadline) {
        const { rows: [activity] } = await admin.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE application_name = $1 AND wait_event_type = 'Lock'
          AND query = 'SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE'`,
          [schema]);
        waiting = activity.waiting;
        if (waiting < 2) await delay(20);
      }
    } finally {
      try {
        await blocker.query('ROLLBACK');
      } finally {
        blocker.release();
      }
    }

    const results = await attempts;
    assert.equal(waiting, 2);
    assert.deepEqual(results?.sort((a, b) => a.status - b.status), [
      { status: 200, body: { organization_id: orgB, user_id: invitee.id, role: 'member' } }, unavailable,
    ]);
    assert.deepEqual((await database.query('SELECT organization_id, role FROM memberships WHERE user_id = $1',
      [invitee.id])).rows, [{ organization_id: orgB, role: 'member' }]);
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
    assert.equal((await api.request(tokenA, orgs, 'POST', { name: 'Rollback probe' })).status, 500);
    assert.deepEqual((await database.query(counts)).rows, before);
  });
});
