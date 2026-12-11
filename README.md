# Multi-Tenant SaaS API

Register with an email and password, then sign in to create organizations and access their projects. Owners can invite registered users as admins or members, list current members, change their roles, and remove them. A user can belong to multiple organizations and have a different role in each.

## Local setup

Use Node.js 24 or newer, npm, PostgreSQL 13 or newer with the `psql` client, and Redis 7.2 or newer. Run the commands from the repository root. The examples use PowerShell.

1. Install dependencies.

   ```powershell
   npm.cmd ci
   ```

2. Configure `psql` to connect to your database using `PGHOST`, `PGPORT`, `PGDATABASE`, and `PGUSER`, with authentication supplied through your local PostgreSQL configuration or a password prompt. Apply the full schema to a fresh database.

   ```powershell
   psql -X -v ON_ERROR_STOP=1 -f db/schema.sql
   ```

   For an existing database, follow the upgrade steps below.

3. Start Redis and set `DATABASE_URL` and `REDIS_URL` in the server process environment. Verify the [Redis deployment requirements](#redis-deployment-requirements) before starting the API.

   ```powershell
   $env:REDIS_URL = 'redis://127.0.0.1:6379'
   npm.cmd start
   ```

   The server binds to `127.0.0.1` on port `3000` by default. Set `PORT` to use a different port.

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

## API endpoints

All 11 API operations are available under `/v1`. The original URLs also work. For example, `POST /auth/login` and `POST /v1/auth/login` accept the same credentials and issue tokens that work on both URL forms. The OpenAPI 3.1 specification describes the versioned routes, request and response schemas, permissions, and errors. [OpenAPI specification](openapi.json)

Send `Content-Type: application/json` for POST and PATCH requests. Standard email addresses are trimmed and lowercased. For a legacy address outside the registration format, use the email exactly as stored when signing in or creating an invitation. Registration accepts passwords of 15 to 128 characters and preserves whitespace in passwords. Sign-in returns a bearer token and its UTC expiration time. Send the token in `Authorization: Bearer <token>` when accessing protected routes.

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

## Try the versioned API locally

With the server running, register a new local test account, sign in, and create an organization and a project. Use an unused email for registration.

```powershell
$api = 'http://127.0.0.1:3000/v1'
$credentials = @{
  email = 'user@example.test'
  password = 'a long example passphrase'
} | ConvertTo-Json
$account = Invoke-RestMethod -Method Post -Uri "$api/auth/register" -ContentType 'application/json' -Body $credentials
$session = Invoke-RestMethod -Method Post -Uri "$api/auth/login" -ContentType 'application/json' -Body $credentials
$headers = @{ Authorization = "Bearer $($session.token)" }

$org = Invoke-RestMethod -Method Post -Uri "$api/organizations" -Headers $headers `
  -ContentType 'application/json' -Body '{"name":"Example organization"}'
$projects = "$api/organizations/$($org.id)/projects"
$project = Invoke-RestMethod -Method Post -Uri $projects -Headers $headers `
  -ContentType 'application/json' -Body '{"name":"Example project"}'

Invoke-RestMethod -Uri $projects -Headers $headers
Invoke-RestMethod -Uri "$projects/$($project.id)" -Headers $headers
```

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
| PostgreSQL integration tests | `npm run test:postgres` | Set `TEST_DATABASE_URL` to a dedicated PostgreSQL test database. The database role needs permission to create schemas. The suite applies `db/schema.sql` in a temporary schema and drops the schema when it finishes. |
| Redis integration tests | `npm run test:redis` | Set `TEST_REDIS_URL` to a dedicated Redis test database. The suite uses temporary client IPs and exercises concurrent requests across instances, shared URL budgets, expiry, and outage recovery. |

In Windows PowerShell, use `npm.cmd` in place of `npm` if script execution policy blocks `npm.ps1`.

To rerun the PostgreSQL suite in PowerShell, replace the connection string with your test database credentials.

```powershell
$env:TEST_DATABASE_URL = 'postgresql://test_user:test_password@127.0.0.1:5432/saas_test'
npm.cmd run test:postgres
```
