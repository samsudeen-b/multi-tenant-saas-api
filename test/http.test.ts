import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startApi } from './client.ts';
import type { Connection } from '../src/store.ts';
import { createStripeBilling } from '../src/stripe.ts';
import { signedStripeRequest, stripeEvent, stripeFixture } from './stripe.ts';

const newToken = () => randomBytes(32).toString('base64url');
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

test('Stripe webhook verifies the raw bytes and rejects stale or live signatures before PostgreSQL', async (t) => {
  const { stripe } = stripeFixture(randomUUID());
  assert.throws(() => createStripeBilling({ STRIPE_SECRET_KEY: 'sk_live_fixture' }), /test secret key/);
  const written: string[] = [];
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values?: string[]) {
      if (sql.startsWith('INSERT INTO stripe_processed_events')) written.push(values![0]);
      else assert.match(sql, /^(BEGIN|COMMIT)$/);
      return { rows: [] as Row[] };
    },
    release() {},
  };
  const stagingReleaseId = `${'a'.repeat(40)}.Release1`;
  const api = await startApi({ async connect() { return connection; } }, { authRateLimiter: async () => 0, stripe, stagingReleaseId });
  t.after(api.close);
  const path = '/v1/billing/stripe/webhook';
  const payload = stripeEvent('evt_unhandled', 'customer.created').replace('"active"', '"é"');
  const signed = signedStripeRequest(payload);
  assert.equal((await api.fetch(path, { ...signed, body: JSON.stringify(JSON.parse(payload)) })).status, 400);
  assert.equal((await api.fetch(path, signedStripeRequest(payload, Math.floor(Date.now() / 1000) - 301))).status, 400);
  assert.equal((await api.fetch(path, signedStripeRequest(stripeEvent('evt_live', 'invoice.paid', 'active', true)))).status, 400);
  assert.equal((await api.fetch(path, signedStripeRequest('{'))).status, 400);
  const unsigned = await api.fetch(path, { ...signed, headers: {} });
  assert.equal(unsigned.status, 400);
  assert.equal(unsigned.headers.get('x-staging-release'), stagingReleaseId);
  assert.equal(unsigned.headers.get('cache-control'), 'no-store');
  assert.deepEqual(written, []);
  const success = await api.fetch(path, signed);
  assert.equal(success.status, 204);
  assert.equal(success.headers.get('x-staging-release'), null);
  assert.equal(await success.text(), '');
  assert.deepEqual(written, ['evt_unhandled']);
});

test('billing checks tenant membership and owner role before calling Stripe', async (t) => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const token = newToken();
  const { stripe, fixture } = stripeFixture(orgId);
  let role = 'admin';
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values?: string[]) {
      const rows = sql.startsWith('SELECT user_id') ? [{ user_id: userId }] :
        sql.startsWith('SELECT role') && values?.[0] === orgId ? [{ role }] : [];
      assert.match(sql, /^(SELECT (user_id|role|id FROM organizations|stripe_customer_id)|BEGIN|COMMIT|ROLLBACK)/);
      return { rows: rows as unknown as Row[] };
    },
    release() {},
  };
  const api = await startApi({ async connect() { return connection; } }, { authRateLimiter: async () => 0, stripe });
  t.after(api.close);
  for (const [method, suffix] of [['GET', ''], ['POST', '/checkout']]) {
    const path = `/organizations/${orgId}/billing${suffix}`;
    assert.equal((await api.request(undefined, path, method)).status, 401);
    assert.equal((await api.request(token, `/organizations/${randomUUID()}/billing${suffix}`, method)).status, 404);
    assert.equal((await api.request(token, path, method)).status, 403);
  }
  role = 'owner';
  const status = await api.fetch(`/v1/organizations/${orgId}/billing`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(status.status, 200);
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await status.json(), { plan: 'free', subscription_status: 'none', project_limit: 3 });
  assert.equal(fixture.customerCreates + fixture.subscriptionReads, 0);
});

test('billing rechecks its deadline after checkout and before locking the organization', async (t) => {
  const userId = randomUUID();
  const orgId = randomUUID();
  const { stripe, fixture } = stripeFixture(orgId);
  for (const slowStep of ['checkout', 'membership']) {
    await t.test(slowStep, async (t) => {
      const statements: string[] = [];
      let checkouts = 0;
      let checkedOut = 0;
      const api = await startApi({
        async connect() {
          if (++checkouts === 2 && slowStep === 'checkout') await delay(1_050);
          checkedOut++;
          return {
            async query<Row extends Record<string, unknown>>(sql: string) {
              statements.push(sql);
              if (sql.startsWith('SELECT role') && slowStep === 'membership') await delay(1_050);
              const rows = sql.startsWith('SELECT user_id') ? [{ user_id: userId }] :
                sql.startsWith('SELECT role') ? [{ role: 'owner' }] : [];
              return { rows: rows as unknown as Row[] };
            },
            release() { checkedOut--; },
          };
        },
      }, { authRateLimiter: async () => 0, stripe });
      t.after(api.close);

      assert.equal((await api.request(newToken(), `/v1/organizations/${orgId}/billing`)).status, 503);
      assert.equal(checkouts, 2);
      assert.equal(checkedOut, 0);
      assert.equal(statements.includes('BEGIN'), slowStep === 'membership');
      assert.equal(statements.includes('ROLLBACK'), slowStep === 'membership');
      assert.ok(!statements.some((sql) => sql.includes('NOWAIT')));
      assert.equal(fixture.subscriptionReads, 0);
    });
  }
});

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
  const project = { id: projectId, organization_id: orgId, name: 'Example', description: '' };
  let projectExists = false;
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values?: string[]) {
      queries.push({ sql, values });
      const rows = sql.startsWith('SELECT user_id FROM auth_tokens') ? [{ user_id: userId }] :
        sql.startsWith('SELECT role') ? [{ role: 'member' }] :
        projectExists && sql.includes('FROM projects') ? [project] : [];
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
  projectExists = true;
  assert.deepEqual(await api.request(token, `/v1/organizations/${orgId}/projects/${projectId}?view=example`), {
    status: 200, body: project,
  });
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
  assert.deepEqual(await api.request(undefined, '/v1/auth/register', 'POST', { email: ' USER@example.test ', password }), {
    status: 201, body: { id: userId, email },
  });
  assert.match(storedPassword, /^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.equal((await api.request(undefined, '/auth/register', 'POST', { email, password })).status, 409);

  const invalid = { status: 401, body: { error: 'Invalid email or password' } };
  assert.deepEqual(await api.request(undefined, '/auth/login', 'POST', { email, password: 'wrong' }), invalid);
  assert.deepEqual(await api.request(undefined, '/auth/login', 'POST', { email: 'unknown@example.test', password }), invalid);
  assert.equal(storedToken, '');
  const loggedIn = await api.request<{ token: string; expires_at: string }>(undefined, '/v1/auth/login', 'POST', { email, password });
  assert.equal(loggedIn.status, 200);
  const { token, expires_at } = loggedIn.body;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(expires_at, '2030-01-01T00:00:00.000Z');
  assert.equal(storedToken, digest(token));

  assert.deepEqual(await api.request(token, `/v1${projectPath}`), { status: 200, body: [] });
  assert.deepEqual(await api.request(token, projectPath), { status: 200, body: [] });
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
  assert.deepEqual(await api.request(undefined, '/v1/auth/register', 'POST', credentials), busy);
  assert.equal(lookups, 2);

  unblockQueries.resolve();
  const responses = await Promise.all([...active, ...waitingAndOverflow]);
  assert.equal(responses.filter(({ status }) => status === 503).length, 1);
  assert.equal(responses.filter(({ status }) => status === 401).length, 10);
  assert.equal(lookups, 10);
  assert.equal((await login()).status, 401);
});

test('auth rate limiting uses the socket address by default and fails closed before database access', async (t) => {
  const checked: string[][] = [];
  let fail = false;
  const api = await startApi({ async connect() { assert.fail('Unexpected database access'); } }, {
    async authRateLimiter(operation, address) {
      checked.push([operation, address]);
      if (fail) throw new Error('Redis disconnected');
      return 1250;
    },
  });
  t.after(api.close);
  const options = {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.1',
      forwarded: 'for=192.0.2.2', 'x-real-ip': '192.0.2.3' },
    body: JSON.stringify({ email: 'user@example.test', password: 'An example passphrase' }),
  };
  for (const prefix of ['', '/v1']) {
    for (const operation of ['register', 'login']) {
      const response = await api.fetch(`${prefix}/auth/${operation}`, options);
      assert.equal(response.status, 429);
      assert.equal(response.headers.get('retry-after'), '2');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { error: 'Too many authentication attempts. Please retry.' });
      assert.deepEqual(checked.at(-1), [operation, '127.0.0.1']);
    }
  }

  fail = true;
  const invalid = await api.fetch('/auth/register', { ...options, body: '{}' });
  assert.equal(invalid.status, 400);
  assert.equal(checked.length, 4);
  const response = await api.fetch('/v1/auth/login', options);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '1');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { error: 'Authentication rate limit is unavailable. Please retry.' });
  const protectedResponse = await api.fetch('/v1/organizations', options);
  assert.equal(protectedResponse.status, 401);
  assert.equal(checked.length, 5);
});

test('auth rate limiting reads the rightmost forwarded address from a configured direct proxy', async (t) => {
  const checked: string[] = [];
  const api = await startApi({ async connect() { assert.fail('Unexpected database access'); } }, {
    trustedProxyIps: ['::ffff:127.0.0.1'],
    async authRateLimiter(_operation, address) {
      checked.push(address);
      return 1;
    },
  });
  t.after(api.close);
  for (const forwarded of ['192.0.2.1, 2001:0db8:0000::0001', '192.0.2.2, invalid', '::ffff:c000:0203']) {
    const response = await api.fetch('/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': forwarded },
      body: JSON.stringify({ email: 'user@example.test', password: 'example' }),
    });
    assert.equal(response.status, 429);
    await response.json();
  }
  assert.deepEqual(checked, ['2001:db8::1', '127.0.0.1', '192.0.2.3']);
});

test('membership routes check current roles and scope every operation to the requested organization', async (t) => {
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const otherOwnerId = randomUUID();
  const ownerToken = newToken();
  const memberToken = newToken();
  const otherOwnerToken = newToken();
  const sessions = new Map([[digest(ownerToken), ownerId], [digest(memberToken), memberId],
    [digest(otherOwnerToken), otherOwnerId]]);
  const memberships = [
    { organization_id: orgId, user_id: ownerId, role: 'owner' },
    { organization_id: orgId, user_id: memberId, role: 'admin' },
    { organization_id: otherOrgId, user_id: otherOwnerId, role: 'owner' },
    { organization_id: otherOrgId, user_id: memberId, role: 'member' },
  ];
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values: string[] = []) {
      let rows: Record<string, unknown>[] = [];
      if (sql.startsWith('SELECT user_id FROM auth_tokens')) {
        const user_id = sessions.get(values[0]);
        if (user_id) rows = [{ user_id }];
      } else if (sql.startsWith('SELECT role FROM memberships')) {
        const [org, user] = values;
        const membership = memberships.find((row) => row.organization_id === org && row.user_id === user);
        if (membership) rows = [{ role: membership.role }];
      } else if (sql.startsWith('SELECT organization_id, user_id, role FROM memberships')) {
        assert.match(sql, /WHERE organization_id = \$1/);
        rows = memberships.filter((row) => row.organization_id === values[0]);
      } else if (/^(UPDATE memberships|DELETE FROM memberships)/.test(sql)) {
        assert.match(sql, /WHERE organization_id = \$1 AND user_id = \$2/);
        const [org, user, role] = values;
        const index = memberships.findIndex((row) => row.organization_id === org && row.user_id === user);
        if (index !== -1) {
          assert.notEqual(memberships[index].role, 'owner');
          if (role) {
            memberships[index].role = role;
            rows = [memberships[index]];
          } else {
            rows = memberships.splice(index, 1);
          }
        }
      } else if (sql.startsWith("SELECT set_config('app.user_id'")) {
        assert.deepEqual(values, [ownerId]);
      } else {
        assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK|SELECT id, organization_id, name, description FROM projects)/);
      }
      return { rows: rows as Row[] };
    },
    release() {},
  };
  const api = await startApi({ async connect() { return connection; } });
  t.after(api.close);

  const members = `/organizations/${orgId}/members`;
  const member = `${members}/${memberId}`;
  const role = { role: 'member' };
  for (const [method, path, body] of [
    ['GET', members], ['PATCH', member, role], ['DELETE', member],
  ] as const) {
    assert.equal((await api.request(undefined, path, method, body)).status, 401);
    assert.equal((await api.request(memberToken, path, method, body)).status, 403);
    assert.equal((await api.request(otherOwnerToken, path, method, body)).status, 404);
  }

  assert.deepEqual(await api.request(ownerToken, members), { status: 200, body: memberships.slice(0, 2) });
  const owner = `${members}/${ownerId.toUpperCase()}`;
  assert.equal((await api.request(ownerToken, owner, 'PATCH', role)).status, 409);
  assert.equal((await api.request(ownerToken, owner, 'DELETE')).status, 409);
  assert.equal((await api.request(ownerToken, member, 'PATCH', { role: 'owner' })).status, 400);
  assert.equal((await api.request(ownerToken, member, 'PATCH', { ...role, organization_id: otherOrgId })).status, 400);
  assert.equal((await api.request(ownerToken, `${members}/${otherOwnerId}`, 'PATCH', role)).status, 404);
  assert.equal((await api.request(ownerToken, `${members}/${otherOwnerId}`, 'DELETE')).status, 404);
  assert.deepEqual(await api.request(ownerToken, `/v1${member}`, 'PATCH', role), {
    status: 200, body: { organization_id: orgId, user_id: memberId, role: 'member' },
  });
  assert.equal((await api.request(memberToken, members)).status, 403);
  assert.deepEqual(await api.request(ownerToken, `/v1${member}`, 'DELETE'), { status: 204, body: undefined });
  assert.equal((await api.request(ownerToken, member, 'DELETE')).status, 404);
  assert.equal((await api.request(memberToken, members)).status, 404);
  assert.equal((await api.request(memberToken, `/organizations/${orgId}/projects`)).status, 404);
  assert.equal((await api.request(memberToken, `/organizations/${otherOrgId}/projects`)).status, 200);
  assert.deepEqual(await api.request(ownerToken, members), {
    status: 200, body: [{ organization_id: orgId, user_id: ownerId, role: 'owner' }],
  });
});

test('invitation routes enforce authentication, owner permissions, recipient, expiry, and tenant scope', async (t) => {
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const owner = { id: randomUUID(), token: newToken() };
  const admin = { id: randomUUID(), token: newToken() };
  const invitee = { id: randomUUID(), token: newToken() };
  const email = 'invitee@example.test';
  const expiresAt = new Date('2030-01-01T00:00:00Z');
  let invitationHash: string | undefined;
  let expired = false;
  let accepted = false;
  const connection: Connection = {
    async query<Row extends Record<string, unknown>>(sql: string, values: string[] = []) {
      let rows: Record<string, unknown>[] = [];
      if (sql.startsWith('SELECT user_id FROM auth_tokens')) {
        const caller = [owner, admin, invitee].find(({ token }) => digest(token) === values[0]);
        if (caller) rows = [{ user_id: caller.id }];
      } else if (sql.startsWith('SELECT role')) {
        const [tenant, user] = values;
        if (tenant === orgId && user === owner.id) rows = [{ role: 'owner' }];
        if (tenant === orgId && user === admin.id) rows = [{ role: 'admin' }];
        if (tenant === orgId && user === invitee.id && accepted) rows = [{ role: 'member' }];
      } else if (sql.startsWith('SELECT id FROM users WHERE email')) {
        assert.deepEqual(values, [email]);
        rows = [{ id: invitee.id }];
      } else if (sql.startsWith('SELECT id FROM users WHERE id')) {
        assert.match(sql, /FOR NO KEY UPDATE/);
        rows = [{ id: values[0] }];
      } else if (sql.startsWith('INSERT INTO organization_invitations')) {
        assert.deepEqual(values.slice(1), [orgId, invitee.id, email, 'member', owner.id]);
        invitationHash = values[0];
        rows = [{ expires_at: expiresAt }];
      } else if (sql.startsWith('SELECT invitation.invited_by')) {
        assert.match(sql, /invitee.email = invitation.email/);
        assert.match(sql, /FOR UPDATE OF invitation/);
        if (invitationHash && values[0] === invitationHash && values[1] === orgId && values[2] === invitee.id) {
          rows = [{ invited_by: owner.id, role: 'member' }];
        }
      } else if (sql.startsWith('DELETE FROM organization_invitations WHERE token_hash')) {
        assert.match(sql, /expires_at > clock_timestamp\(\)/);
        if (!expired && values[0] === invitationHash) {
          rows = [{ token_hash: invitationHash }];
          invitationHash = undefined;
        }
      } else if (sql.startsWith('DELETE FROM organization_invitations WHERE organization_id')) {
        assert.deepEqual(values, [orgId, invitee.id]);
      } else if (sql.startsWith("SELECT set_config('app.user_id'")) {
        assert.deepEqual(values, [owner.id]);
      } else if (sql.startsWith('INSERT INTO memberships')) {
        assert.deepEqual(values, [orgId, invitee.id, 'member']);
        accepted = true;
        rows = [{ organization_id: orgId, user_id: invitee.id, role: 'member' }];
      } else {
        assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK|SELECT 1 FROM memberships|SELECT id, organization_id)/);
      }
      return { rows: rows as Row[] };
    },
    release() {},
  };
  const api = await startApi({ async connect() { return connection; } });
  t.after(api.close);

  const invitations = (id: string) => `/v1/organizations/${id}/invitations`;
  const projects = (id: string) => `/organizations/${id}/projects`;
  const create = (caller: string | undefined, id = orgId, role = 'member') =>
    api.request<{ token: string; expires_at: string }>(caller, invitations(id), 'POST', { email: ' Invitee@example.test ', role });
  assert.equal((await create(undefined)).status, 401);
  assert.equal((await create(admin.token)).status, 403);
  assert.equal((await create(owner.token, otherOrgId)).status, 404);
  assert.equal((await create(owner.token, orgId, 'owner')).status, 400);

  const created = await create(owner.token);
  assert.equal(created.status, 201);
  const { token, expires_at } = created.body;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(invitationHash, digest(token));
  assert.equal(expires_at, expiresAt.toISOString());

  const accept = (caller: string | undefined, id = orgId) =>
    api.request(caller, `${invitations(id)}/accept`, 'POST', { token });
  const unavailable = { status: 404, body: { error: 'Invitation not found' } };
  assert.equal((await accept(undefined)).status, 401);
  assert.deepEqual(await accept(admin.token), unavailable);
  assert.deepEqual(await accept(invitee.token, otherOrgId), unavailable);
  assert.equal((await api.request(invitee.token, `${invitations(orgId)}/accept`, 'POST', { token, role: 'admin' })).status, 400);
  assert.equal((await api.request(invitee.token, projects(orgId))).status, 404);

  expired = true;
  assert.deepEqual(await accept(invitee.token), unavailable);
  assert.equal((await api.request(invitee.token, projects(orgId))).status, 404);
  expired = false;
  const results = await Promise.all([accept(invitee.token), accept(invitee.token)]);
  assert.deepEqual(results.sort((a, b) => a.status - b.status), [
    { status: 200, body: { organization_id: orgId, user_id: invitee.id, role: 'member' } }, unavailable,
  ]);
  assert.deepEqual(await accept(invitee.token), unavailable);
  assert.equal((await api.request(invitee.token, projects(orgId))).status, 200);
  assert.equal((await api.request(invitee.token, projects(otherOrgId))).status, 404);
});
