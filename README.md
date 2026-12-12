# Multi-Tenant SaaS API

Register with an email and password, then sign in to create organizations and access their projects. Owners can manage members, view billing status, and start Stripe test Checkout for the Pro organization plan. A user can belong to multiple organizations and have a different role in each.

## Local setup

Use Node.js 24 or newer, npm, PostgreSQL 13 or newer with the `psql` client, and Redis 7.2 or newer. Run the commands from the repository root. The examples use PowerShell.

1. Install dependencies.

   ```powershell
   npm.cmd ci
   ```

2. Configure `psql` to connect to your database using `PGHOST`, `PGPORT`, `PGDATABASE`, and `PGUSER`, with authentication supplied through your local PostgreSQL configuration or a password prompt. If the local database does not exist yet, create it with `createdb --maintenance-db=postgres $env:PGDATABASE` using a PostgreSQL login with database creation privileges. Apply the full schema to the fresh database.

   ```powershell
   psql -X -v ON_ERROR_STOP=1 -f db/schema.sql
   ```

   For an existing database, follow the upgrade steps below.

3. Start Redis and set `DATABASE_URL` and `REDIS_URL` in the server process environment. Verify the [Redis deployment requirements](#redis-deployment-requirements) before starting the API.

   ```powershell
   $env:DATABASE_URL = 'postgresql://local_user:local_password@127.0.0.1:5432/saas_demo'
   $env:REDIS_URL = 'redis://127.0.0.1:6379'
   npm.cmd start
   ```

   Replace the example database URL with the connection string for the database initialized in step 2. Percent-encode reserved characters in the username or password. The server binds to `127.0.0.1` on port `3000` by default. Set `PORT` to use a different port.

## Redis deployment requirements

Point all API instances for the same deployment at the same Redis database. The Redis instance must use `maxmemory-policy noeviction`. Eviction can remove a live rate-limit counter before its window expires. The next request then starts a fresh window and can allow extra attempts. Do not use an eviction-enabled Redis instance for this limiter.

Check the setting on the Redis instance configured by `REDIS_URL`. Add your deployment's connection options to `redis-cli` when it runs on a different host or port or requires authentication or TLS. The returned policy must be `noeviction`.

```powershell
redis-cli CONFIG GET maxmemory-policy
```

## Upgrade from Milestone 1

1. Keep the Milestone 1 API and its bearer tokens active during setup. On a trusted operator machine, set `DATABASE_URL` to the existing database with credentials that can read and update `users`.
2. Find the existing user IDs in PostgreSQL with `SELECT id, email FROM users WHERE password_hash = 'bearer-only';`. For each account that needs to retain access, verify the UUID with the account holder and set a password. The following example uses the masked input prompt in PowerShell 7.2 or later.

   ```powershell
   $userId = Read-Host 'Existing user UUID'
   Read-Host 'New password (15 to 128 characters)' -MaskInput | node src/setup-legacy-password.ts $userId
   ```

   The command reads the UTF-8 password from stdin and changes only the hash on that user row. The user ID, ownership, and memberships are preserved. A second run for the same UUID fails once its placeholder has been replaced. Give the account holder the new credential through a private channel. [PowerShell `Read-Host` documentation](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.utility/read-host)

3. Apply the migration once to the existing database.

   ```powershell
   psql -X -v ON_ERROR_STOP=1 -f db/migrations/002a_auth_tokens.sql
   ```

4. Start the Milestone 2A API on a separate port and verify that upgraded owners can sign in with their existing email and access their existing organizations' project routes. Switch clients to the new API and retire the Milestone 1 API and tokens after verification. The new API accepts tokens issued by its login endpoint.

## Upgrade from Milestone 2A

Apply the invitation migration once before starting the Milestone 2B API. For a Milestone 1 database, complete the Milestone 2A upgrade first. A fresh database already gets the invitation table from `db/schema.sql`.

```powershell
psql -X -v ON_ERROR_STOP=1 -f db/migrations/002b_organization_invitations.sql
```

## Upgrade from Milestone 2B

Membership management uses the existing schema. Deploy the updated API after applying the Milestone 2B migration.

## Upgrade from Milestone 2C

Apply the billing migration once to an existing database before starting the Milestone 3 API. Fresh databases get the billing tables from `db/schema.sql`.

```powershell
psql -X -v ON_ERROR_STOP=1 -f db/migrations/003_organization_billing.sql
```

Existing organizations begin on Free. Their projects remain accessible even if they already exceed the free limit.

## API endpoints

All 14 API operations are available under `/v1` and at their unversioned aliases. The OpenAPI 3.1 specification describes the versioned routes, request and response schemas, permissions, and errors. [OpenAPI specification](openapi.json)

Send `Content-Type: application/json` for requests with a JSON body. Standard email addresses are trimmed and lowercased. For a legacy address outside the registration format, use the email exactly as stored when signing in or creating an invitation. Registration accepts passwords of 15 to 128 characters and preserves whitespace in passwords. Sign-in returns a bearer token and its UTC expiration time. Send the token in `Authorization: Bearer <token>` when accessing protected routes.

| Method and path | Access | Request body | Success response |
| --- | --- | --- | --- |
| `POST /v1/auth/register` | Public | `{"email":"user@example.test","password":"a long example passphrase"}` | `201` with `id` and `email` |
| `POST /v1/auth/login` | Public | `{"email":"user@example.test","password":"a long example passphrase"}` | `200` with `token` and `expires_at` |
| `POST /v1/organizations` | Any authenticated user. The creator becomes the owner. | `{"name":"Example organization"}` | `201` with `id` and `name` |
| `POST /v1/organizations/{orgId}/invitations` | Current owner of the organization | `{"email":"invitee@example.test","role":"member"}` | `201` with `token` and `expires_at` |
| `POST /v1/organizations/{orgId}/invitations/accept` | Signed-in account named by the invitation | `{"token":"<invitation token>"}` | `200` with `organization_id`, `user_id`, and `role` |
| `GET /v1/organizations/{orgId}/members` | Current owner of the organization | — | `200` with an array of memberships sorted by `user_id`, including the owner |
| `PATCH /v1/organizations/{orgId}/members/{userId}` | Current owner of the organization | `{"role":"admin"}` | `200` with the updated membership |
| `DELETE /v1/organizations/{orgId}/members/{userId}` | Current owner of the organization | — | `204` with an empty body |
| `POST /v1/organizations/{orgId}/projects` | Owner or admin of the organization | `{"name":"Example project","description":"Optional text"}` | `201` with the project |
| `POST /v1/organizations/{orgId}/billing/checkout` | Current owner of the organization | Empty | `200` with the hosted test Checkout `url` |
| `GET /v1/organizations/{orgId}/billing` | Current owner of the organization | Empty | `200` with `plan`, `subscription_status`, and `project_limit` |
| `POST /v1/billing/stripe/webhook` | Stripe test delivery authenticated by `Stripe-Signature` | Raw Stripe event JSON | `204` |
| `GET /v1/organizations/{orgId}/projects` | Any member of the organization | — | `200` with an array of projects |
| `GET /v1/organizations/{orgId}/projects/{projectId}` | Any member of the organization | — | `200` with the project |

Registration email addresses have a maximum of 254 characters after trimming and lowercasing. The local part is limited to 64 characters and uses dot-separated segments. The normalized domain requires at least two labels, each 1–63 characters, made of ASCII letters, digits, or interior hyphens.

Trimmed organization and project names must contain 1–200 Unicode code points. Project descriptions preserve whitespace, default to an empty string, and allow up to 2,000 Unicode code points. For example, `😀` counts as one code point. Names and descriptions disallow NUL. Each project includes `id`, `organization_id`, `name`, and `description`.

Registration returns `409` for a duplicate email. Login returns `401` with the same response for an unknown email or incorrect password. Protected routes return `401` for missing, invalid, or expired tokens, `403` for an insufficient role, and `404` when the organization is outside the caller's memberships or the project is absent from the requested organization.

Each listed or updated membership includes `organization_id`, `user_id`, and `role`. PATCH accepts `admin` or `member` and returns `400` for other roles. PATCH and DELETE return `404` if the target lacks a membership in the requested organization and `409` if the target is its owner. Ownership transfer is outside this milestone.

After body and credential validation, Redis allows each client IP 5 registration attempts and 10 login attempts in separate 60-second windows. Each window starts with its first valid attempt. The original and `/v1` routes share the same budget for each operation across all API instances using the same Redis database. Attempts that pass the Redis check count even if authentication fails or the local queue is full. Once a budget is exhausted, the API returns `429 Too Many Requests` with `Retry-After` set to the remaining seconds rounded up. Rejected attempts leave the expiry unchanged.

The Redis check runs before the per-server queue of two active and eight waiting requests and before scrypt. If Redis is disconnected, returns an error, or takes more than one second to answer, registration and login return `503 Service Unavailable` with `Retry-After: 1` without hashing a password. A full local queue also returns `503` with `Retry-After: 1`. Other routes use PostgreSQL as before. Unknown accounts that pass the rate limit and queue still go through password derivation.

The client IP comes from the TCP socket by default. To use `X-Forwarded-For`, set `TRUSTED_PROXY_IPS` to a comma-separated list of exact IP addresses for the proxies that connect directly to the API. Those proxies must append the IP of their immediate client as the rightmost value or replace the header with that IP. Allow only those proxies to connect from the configured addresses. The API uses the socket IP when the header is missing or its rightmost value is invalid.

Error responses use a JSON object with an `error` string. For example, a protected request without a bearer token returns `401 Unauthorized` with `WWW-Authenticate: Bearer` and the body `{"error":"Authentication required"}`.

## Stripe test billing

Free allows 3 projects per organization. Pro allows 25 and uses a single fixed-price monthly subscription. At the applicable limit, creation returns `409`. Owners and admins can create projects under the same organization-wide limit. Existing projects remain readable after cancellation or a failed payment.

Pro requires Stripe to report an active subscription for the configured Price, with a paid latest invoice, active collection, and a current billing period. Scheduled cancellation retains access until the paid period or scheduled cancellation time ends, whichever comes first. A Checkout redirect has no effect on billing. The status endpoint and creations above the free limit verify current state with Stripe. A verification error returns `503` when Stripe is required. The owner can use Checkout again after the previous subscription ends and the previous Checkout attempt expires. An open session is reused and expires two hours after the attempt begins.

Billing operations and project creation use at most two of the API instance's ten PostgreSQL pool connections. Requests contending for the same organization lock across instances release their connection before retrying. Each billing transaction has one second to wait for admission and start a lock attempt. When that time expires or the admission queue fills, the API returns `503` with `Retry-After: 1`. Sign-in and project reads use the remaining pool capacity.

### Configure a Stripe sandbox

1. In a Stripe sandbox, create a Pro product with a positive, fixed per-unit Price billed monthly. Use the Price ID from that sandbox. Keep the test secret key and webhook signing secret in process environment variables or your secret manager. Never commit them. Use the same Stripe sandbox, Price, and return URLs across API instances that share a database. [Stripe testing environments](https://docs.stripe.com/testing-use-cases)
2. In one terminal, authenticate the Stripe CLI to that sandbox and forward snapshot events to the API. Copy the signing secret from `stripe listen` privately. For a deployed test API, configure the same event types in Stripe and use that endpoint's signing secret. [Stripe webhook setup](https://docs.stripe.com/webhooks)

   ```powershell
   stripe login
   $events = 'checkout.session.completed,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,customer.subscription.paused,customer.subscription.resumed,invoice.paid,invoice.payment_failed,invoice.payment_action_required,invoice.voided,invoice.marked_uncollectible'
   stripe listen --events $events --forward-to http://127.0.0.1:3000/v1/billing/stripe/webhook
   ```

3. In the API terminal, set the Stripe variables alongside the usual PostgreSQL and Redis settings. Point the return URLs at pages you control. HTTPS and loopback HTTP are accepted. These pages can display instructions to check billing status.

   ```powershell
   $env:STRIPE_SECRET_KEY = Read-Host 'Stripe sandbox secret key' -MaskInput
   $env:STRIPE_WEBHOOK_SECRET = Read-Host 'Stripe webhook signing secret' -MaskInput
   $env:STRIPE_PRO_PRICE_ID = Read-Host 'Monthly sandbox Price ID'
   $env:STRIPE_CHECKOUT_SUCCESS_URL = 'http://127.0.0.1:8080/billing/success'
   $env:STRIPE_CHECKOUT_CANCEL_URL = 'http://127.0.0.1:8080/billing/cancel'
   npm.cmd start
   ```

Omit all five Stripe variables to run without Stripe. New organizations can use Free in that configuration. Linked organizations require Stripe credentials to verify billing and create projects beyond the free allowance. Webhooks verify the signature over the original body with a five-minute timestamp tolerance. Forward the body unchanged. PostgreSQL commits each event ID and any subscription update together so a failed reconciliation can be retried. Events for unknown customers are acknowledged without changing organization billing.

### Verify a credentialed sandbox flow

**Pending Stripe account access.** Hosted Checkout and signed webhook delivery from Stripe still need to be verified with a real sandbox account. **Staging HTTPS is not deployed.** Deployment instructions are in the [staging runbook](STAGING.md).

In PowerShell 7.2 or later, sign in as the owner from [the local API walkthrough](#try-the-versioned-api-locally) after restarting the API with the sandbox settings and the same database. The walkthrough prints the owner email and organization UUID and gives the local password in the script. Open the returned URL in a browser and use a Stripe test card. A successful payment should lead to `pro`, `active`, and a `project_limit` of `25` after Stripe reports the paid subscription. Try a decline with a separate test organization and confirm it stays on Free. Cancel the paid test subscription immediately from the sandbox dashboard and confirm it returns to Free. A renewal failure can be checked when Stripe attempts the next invoice with a declining test payment method. [Stripe test cards](https://docs.stripe.com/testing#cards)

```powershell
$api = 'http://127.0.0.1:3000/v1'
$email = Read-Host 'Local organization owner email'
$password = Read-Host 'Local organization owner password' -MaskInput
$credentials = @{ email = $email; password = $password } | ConvertTo-Json
$session = Invoke-RestMethod -Method Post -Uri "$api/auth/login" -ContentType 'application/json' -Body $credentials
$headers = @{ Authorization = "Bearer $($session.token)" }
$orgId = Read-Host 'Organization UUID'
$billing = "$api/organizations/$orgId/billing"
$checkout = Invoke-RestMethod -Method Post -Uri "$billing/checkout" -Headers $headers
Start-Process $checkout.url
Invoke-RestMethod -Uri $billing -Headers $headers
```

The [simulated billing demo](#simulate-stripe-billing-and-webhook-delivery) runs locally with fixture signatures and a simulated Stripe API.

## Try the versioned API locally

Use a fresh local database for the demo and start the API as described in [Local setup](#local-setup). In the API terminal, clear the Stripe settings before running `npm.cmd start`.

```powershell
foreach ($name in 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRO_PRICE_ID',
                  'STRIPE_CHECKOUT_SUCCESS_URL', 'STRIPE_CHECKOUT_CANCEL_URL') {
  Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}
npm.cmd start
```

From a second PowerShell terminal, run this block. It checks each HTTP status and the relevant response fields. Each run uses unique test emails and organization names. If a quick rerun hits the Redis rate limit, wait for the `Retry-After` interval. Bearer and invitation tokens stay in memory.

```powershell
@'
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const api = 'http://127.0.0.1:3000/v1';
const run = randomUUID();
const password = 'A local demo passphrase only';

async function request(label, expected, method, path, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${api}${path}`, { method, headers, body: JSON.stringify(body) });
  const data = response.status === 204 ? undefined : await response.json();
  assert.equal(response.status, expected, label);
  console.log(`${label}: ${response.status}${data?.error ? ` ${data.error}` : ''}`);
  return data;
}

async function account(label) {
  const email = `${label}-${run}@example.test`;
  const credentials = { email, password };
  const user = await request(`${label} registration`, 201, 'POST', '/auth/register', undefined, credentials);
  assert.equal(user.email, email);
  const session = await request(`${label} login`, 200, 'POST', '/auth/login', undefined, credentials);
  assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(Date.parse(session.expires_at) > Date.now());
  return { ...user, token: session.token };
}

const owner = await account('owner');
const guest = await account('guest');
const ownerOrg = await request('Owner organization', 201, 'POST', '/organizations', owner.token, { name: `Owner ${run}` });
const guestOrg = await request('Guest organization', 201, 'POST', '/organizations', guest.token, { name: `Guest ${run}` });
const a = `/organizations/${ownerOrg.id}`;
const b = `/organizations/${guestOrg.id}`;
const project = await request('Owner project 1', 201, 'POST', `${a}/projects`, owner.token, { name: 'Owner project 1' });
const guestProject = await request('Guest project', 201, 'POST', `${b}/projects`, guest.token, { name: 'Guest project' });

await request('Guest cannot list owner projects before joining', 404, 'GET', `${a}/projects`, guest.token);
await request('Owner cannot read guest organization', 404, 'GET', `${b}/projects`, owner.token);
await request('Owner project UUID under guest organization', 404, 'GET', `${b}/projects/${project.id}`, guest.token);

const invitation = await request('Owner invites guest', 201, 'POST', `${a}/invitations`, owner.token,
  { email: guest.email, role: 'member' });
await request('Wrong account tries to accept', 404, 'POST', `${a}/invitations/accept`, owner.token, { token: invitation.token });
const joined = await request('Guest accepts invitation', 200, 'POST', `${a}/invitations/accept`, guest.token,
  { token: invitation.token });
assert.deepEqual(joined, { organization_id: ownerOrg.id, user_id: guest.id, role: 'member' });
const shared = await request('Guest lists owner projects', 200, 'GET', `${a}/projects`, guest.token);
assert.deepEqual(shared.map(({ id }) => id), [project.id]);
const read = await request('Guest reads owner project', 200, 'GET', `${a}/projects/${project.id}`, guest.token);
assert.equal(read.id, project.id);
await request('Member creation denied', 403, 'POST', `${a}/projects`, guest.token, { name: 'Denied' });

const members = `${a}/members`;
const membership = `${members}/${guest.id}`;
await request('Member cannot list memberships', 403, 'GET', members, guest.token);
const list = await request('Owner lists memberships', 200, 'GET', members, owner.token);
assert.deepEqual(Object.fromEntries(list.map(({ user_id, role }) => [user_id, role])),
  { [owner.id]: 'owner', [guest.id]: 'member' });
const promoted = await request('Owner promotes guest', 200, 'PATCH', membership, owner.token, { role: 'admin' });
assert.equal(promoted.role, 'admin');
await request('Admin creates project 2 with the same token', 201, 'POST', `${a}/projects`, guest.token, { name: 'Owner project 2' });
const demoted = await request('Owner demotes guest', 200, 'PATCH', membership, owner.token, { role: 'member' });
assert.equal(demoted.role, 'member');
await request('Demoted member creation denied', 403, 'POST', `${a}/projects`, guest.token, { name: 'Denied again' });

const billing = await request('Owner reads Free billing', 200, 'GET', `${a}/billing`, owner.token);
assert.deepEqual(billing, { plan: 'free', subscription_status: 'none', project_limit: 3 });
console.log(JSON.stringify(billing));
await request('Owner creates project 3', 201, 'POST', `${a}/projects`, owner.token, { name: 'Owner project 3' });
await request('Free project 4 denied', 409, 'POST', `${a}/projects`, owner.token, { name: 'Over limit' });
const atLimit = await request('Owner lists projects at Free limit', 200, 'GET', `${a}/projects`, owner.token);
assert.equal(atLimit.length, 3);
await request('Checkout without Stripe settings', 503, 'POST', `${a}/billing/checkout`, owner.token);
await request('Unsigned webhook', 400, 'POST', '/billing/stripe/webhook', undefined, {});

await request('Owner removes guest', 204, 'DELETE', membership, owner.token);
await request('Removed guest loses access with the same token', 404, 'GET', `${a}/projects`, guest.token);
await request('Removed guest cannot reuse invitation', 404, 'POST', `${a}/invitations/accept`, guest.token,
  { token: invitation.token });
const retained = await request('Guest still reads their own organization', 200, 'GET', `${b}/projects`, guest.token);
assert.deepEqual(retained.map(({ id }) => id), [guestProject.id]);
console.log(`Demo owner email ${owner.email}, organization UUID ${ownerOrg.id}`);
'@ | node --input-type=module -
```

### Observed local output

Run on 2026-12-12 with Node.js 26.7.0, PostgreSQL 17.12, and Redis 8.0.5. The commands used `npm.cmd ci` and `psql -X -v ON_ERROR_STOP=1 -d $env:DATABASE_URL -f db/schema.sql` against a fresh database. The API ran on port `3000`, with PostgreSQL at `127.0.0.1:55442` and `REDIS_URL=redis://127.0.0.1:56382/1`. `redis-cli -p 56382 CONFIG GET maxmemory-policy` in Ubuntu on WSL returned `noeviction`.

```text
owner registration: 201
owner login: 200
guest registration: 201
guest login: 200
Owner organization: 201
Guest organization: 201
Owner project 1: 201
Guest project: 201
Guest cannot list owner projects before joining: 404 Organization not found
Owner cannot read guest organization: 404 Organization not found
Owner project UUID under guest organization: 404 Project not found
Owner invites guest: 201
Wrong account tries to accept: 404 Invitation not found
Guest accepts invitation: 200
Guest lists owner projects: 200
Guest reads owner project: 200
Member creation denied: 403 Project creation requires an owner or admin
Member cannot list memberships: 403 Membership management requires an owner
Owner lists memberships: 200
Owner promotes guest: 200
Admin creates project 2 with the same token: 201
Owner demotes guest: 200
Demoted member creation denied: 403 Project creation requires an owner or admin
Owner reads Free billing: 200
{"plan":"free","subscription_status":"none","project_limit":3}
Owner creates project 3: 201
Free project 4 denied: 409 Organization project limit reached
Owner lists projects at Free limit: 200
Checkout without Stripe settings: 503 Stripe billing is unavailable
Unsigned webhook: 400 Stripe-Signature is required
Owner removes guest: 204
Removed guest loses access with the same token: 404 Organization not found
Removed guest cannot reuse invitation: 404 Invitation not found
Guest still reads their own organization: 200
Demo owner email <generated email>, organization UUID <generated UUID>
```

## Simulate Stripe billing and webhook delivery

Run these commands from the repository root. Set `TEST_DATABASE_URL` to a dedicated local PostgreSQL test database that allows your login to create schemas. The test applies `db/schema.sql` in a new schema and removes it at the end. It registers fresh accounts and creates separate organizations there. The test starts its own loopback HTTP servers and supplies the Stripe adapter with fixture responses and locally signed event bodies. You can run it without the demo server, Redis, a Stripe account, Stripe credentials, the Stripe CLI, or a connection to Stripe.

```powershell
$env:TEST_DATABASE_URL = 'postgresql://test_user:test_password@127.0.0.1:5432/saas_test'
node --test test/postgres.test.ts
node --test --test-name-pattern 'Stripe webhook verifies the raw bytes' test/http.test.ts
```

Replace the example database URL with the connection string for your dedicated test database. The PostgreSQL suite includes Checkout and subscription reconciliation across two API instances. The HTTP test checks signatures on the original body.

### Observed simulated results

| Step | Observed result |
| --- | --- |
| Tenant and Free limit | The other tenant received `404` on billing and Checkout. Its own billing stayed `free`/`none` with a limit of `3`. Five concurrent project creates in the billing tenant across two API instances produced three `201` and two `409` responses. |
| Simulated Checkout | The fixture dropped the first response and the API returned `503`. Concurrent retries returned `200` with the same fixture URL and reused the same Checkout idempotency key. `checkout.session.completed` returned `204` and the fourth project still returned `409`. |
| Local signed delivery | The raw signed body returned `204`. A modified body, stale signature, live-mode event, malformed JSON, and missing signature each returned `400`. |
| Paid subscription and replay | Signed `invoice.paid` and `customer.subscription.updated` deliveries returned `204`. Replaying `invoice.paid` returned `204` without a second reconciliation for that event. Billing returned `200` with `{"plan":"pro","subscription_status":"active","project_limit":25}`. |
| Failed payment, retry, and cancellation | An unpaid invoice blocked creation above the Free limit. An unavailable fixture returned `503` without recording the event, and retrying it returned `204`. An unpaid subscription and then a canceled subscription each returned Free billing with limit `3`. |
| Replacement subscription | After an active replacement subscription was recognized, the final project count was `25`. Of 24 concurrent creation requests, 22 returned `201` and two returned `409`. |

## Try invitations locally

1. Register and sign in as two separate users on the loopback API. As the owner, create an organization and use your login token to send `POST /v1/organizations/{orgId}/invitations` with the invitee's registered email and either `admin` or `member`.
2. The API returns the invitation token once in the JSON response with `Cache-Control: no-store`. It expires after 24 hours. Share the organization ID and invitation token directly with the intended person over a trusted private channel. For a two-account test on one machine, keep the token in memory in your local client. Keep it out of URLs, shell history, request logs, screenshots, and shared files. This demo sends no email.
3. As the invitee, use your own login token in the `Authorization` header. Send the invitation token in the JSON body of `POST /v1/organizations/{orgId}/invitations/accept`. After a successful response, your existing login token can access that organization's projects according to the granted role.

Creation returns `404` for an unregistered address and `409` for an existing member. Acceptance returns the same `404` for an unknown, expired, used, or mismatched invitation, and `409` if the invitee already has a membership. The invitation grants access only when acceptance commits. PostgreSQL stores the invitation token's SHA-256 digest. A successful acceptance removes every outstanding invitation for that account in the issuing organization in the same transaction as the membership insert. If the owner later removes the membership, rejoining requires a new invitation.

## Authentication and tenant isolation

- Passwords are stored as scrypt hashes with a fresh random salt for each registration.
- Each sign-in generates a random 32-byte bearer token that expires after 24 hours. PostgreSQL stores its SHA-256 digest, user ID, and expiration time. Each protected request checks that digest and expiration in PostgreSQL.
- The server cleans up expired sessions and invitations at startup and every minute. Each run deletes up to 1,000 expired rows from each table using its expiry index. Both kinds of token become unusable at expiration, even before cleanup runs.
- Membership management and project requests check the caller's current membership and role in the organization named in the URL. Role changes apply to subsequent requests with the same token. Once membership removal commits, the same token receives `404` for that organization's membership and project routes and retains its permissions in the user's other organizations. Project lists filter by organization ID. Individual reads also filter by project ID.
- Organization creation writes the organization and its owner membership in one transaction. A PostgreSQL trigger restricts membership changes to organization owners and prevents removal or demotion of the sole owner. Invitation acceptance applies the issuing owner's grant through the same trigger after checking the signed-in account and its current email.

## Tests

| Check | Command | Requirements |
| --- | --- | --- |
| HTTP tests | `npm test` | Uses a test double for the database. Checks versioned requests, the original URLs, and the OpenAPI operation list against the HTTP router. |
| Typecheck | `npm run typecheck` | Runs `tsc --noEmit`. |
| PostgreSQL integration tests | `npm run test:postgres` | Set `TEST_DATABASE_URL` to a dedicated PostgreSQL test database. A login with `CREATEROLE` and `CREATE` on the test database is sufficient. The staging checks give that login explicit permission to assume a temporary runtime role and use Git history to load the previous committed schema for the upgrade test. |
| Redis integration tests | `npm run test:redis` | Set `TEST_REDIS_URL` to a dedicated Redis test database. The suite uses temporary client IPs and exercises concurrent requests across instances, shared URL budgets, expiry, and outage recovery. |

In Windows PowerShell, use `npm.cmd` in place of `npm` if script execution policy blocks `npm.ps1`.

The 2026-12-12 demo run passed `npm.cmd test` (20 tests), `npm.cmd run typecheck`, `npm.cmd run test:postgres` (22 tests), and `npm.cmd run test:redis` (4 tests, with `TEST_REDIS_URL=redis://127.0.0.1:56382/2`). Both simulated Stripe commands above passed as well.

To rerun the PostgreSQL suite in PowerShell, replace the connection string with your test database credentials.

```powershell
$env:TEST_DATABASE_URL = 'postgresql://test_user:test_password@127.0.0.1:5432/saas_test'
npm.cmd run test:postgres
```
