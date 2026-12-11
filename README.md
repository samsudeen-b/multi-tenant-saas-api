# Multi-Tenant SaaS API

Register with an email and password, then sign in to create organizations and access their projects. A user can belong to multiple organizations and have a different role in each.

## Local setup

Use Node.js 24 or newer, npm, and PostgreSQL 13 or newer with the `psql` client. Run the commands from the repository root. The examples use PowerShell.

1. Install dependencies.

   ```powershell
   npm.cmd ci
   ```

2. Configure `psql` to connect to your database using `PGHOST`, `PGPORT`, `PGDATABASE`, and `PGUSER`, with authentication supplied through your local PostgreSQL configuration or a password prompt. Apply the full schema to a fresh database.

   ```powershell
   psql -X -v ON_ERROR_STOP=1 -f db/schema.sql
   ```

   To upgrade a Milestone 1 database, follow the upgrade steps below instead.

3. Set `DATABASE_URL` in the server process environment and start the API.

   ```powershell
   npm.cmd start
   ```

   The server binds to `127.0.0.1` on port `3000` by default. Set `PORT` to use a different port.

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

## API endpoints

Send `Content-Type: application/json` for POST requests. Standard email addresses are trimmed and lowercased. For a legacy address outside the registration format, sign in using the email exactly as stored. Registration accepts passwords of 15 to 128 characters and preserves whitespace in passwords. Sign-in returns a bearer token and its UTC expiration time. Send the token in `Authorization: Bearer <token>` when accessing protected routes.

| Method and path | Access | Request body | Success response |
| --- | --- | --- | --- |
| `POST /auth/register` | Public | `{"email":"user@example.test","password":"a long example passphrase"}` | `201` with `id` and `email` |
| `POST /auth/login` | Public | `{"email":"user@example.test","password":"a long example passphrase"}` | `200` with `token` and `expires_at` |
| `POST /organizations` | Any authenticated user. The creator becomes the owner. | `{"name":"Example organization"}` | `201` with `id` and `name` |
| `POST /organizations/:orgId/projects` | Owner or admin of the organization | `{"name":"Example project","description":"Optional text"}` | `201` with the project |
| `GET /organizations/:orgId/projects` | Any member of the organization | — | `200` with an array of projects |
| `GET /organizations/:orgId/projects/:projectId` | Any member of the organization | — | `200` with the project |

Organization and project names are trimmed and must contain 1–200 characters. The project description defaults to an empty string and accepts up to 2,000 characters. Each project includes `id`, `organization_id`, `name`, and `description`.

Registration returns `409` for a duplicate email. Login returns `401` with the same response for an unknown email or incorrect password. Protected routes return `401` for missing, invalid, or expired tokens, `403` for an insufficient role, and `404` when the organization is outside the caller's memberships or the project is absent from the requested organization.

Registration and login share a per-server limit of two active requests and eight waiting requests after body validation. Excess requests receive `503 Service Unavailable` with `Retry-After: 1`. Unknown accounts still go through password derivation.

## Authentication and tenant isolation

- Passwords are stored as scrypt hashes with a fresh random salt for each registration.
- Each sign-in generates a random 32-byte bearer token that expires after 24 hours. PostgreSQL stores its SHA-256 digest, user ID, and expiration time. Each protected request checks that digest and expiration in PostgreSQL.
- The server cleans up expired token rows at startup and every minute. Each run deletes up to 1,000 expired rows using the expiry index. A token becomes unusable at its expiration time independently of cleanup.
- Project requests check the caller's current membership and role in the organization named in the URL. Once membership removal commits, the same token receives `404` for that organization's project routes. Project lists filter by organization ID. Individual reads also filter by project ID.
- Organization creation writes the organization and its owner membership in one transaction. A PostgreSQL trigger restricts membership changes to organization owners and prevents removal or demotion of the sole owner. Membership changes are exercised directly in the database integration tests.

## Tests

| Check | Command | Requirements |
| --- | --- | --- |
| HTTP tests | `npm test` | Uses a test double for the database. |
| Typecheck | `npm run typecheck` | Runs `tsc --noEmit`. |
| PostgreSQL integration tests | `npm run test:postgres` | Set `TEST_DATABASE_URL` to a dedicated PostgreSQL test database. The database role needs permission to create schemas. The suite applies `db/schema.sql` in a temporary schema and drops the schema when it finishes. |

In Windows PowerShell, use `npm.cmd` in place of `npm` if script execution policy blocks `npm.ps1`.

To rerun the PostgreSQL suite in PowerShell, replace the connection string with your test database credentials.

```powershell
$env:TEST_DATABASE_URL = 'postgresql://test_user:test_password@127.0.0.1:5432/saas_test'
npm.cmd run test:postgres
```
