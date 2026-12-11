# Multi-Tenant SaaS API

Teams need a shared place to manage projects while keeping each organization's data private. A user can belong to multiple organizations and have a different role in each. The first milestone delivers organization creation and tenant-scoped project creation, listing, and retrieval.

**Authentication currently uses pre-provisioned bearer credentials.** Registration, sign-in, and membership management have no HTTP endpoints in this milestone. **Billing and Redis are not implemented.**

## Architecture

- [`src/server.ts`](src/server.ts) starts a Node.js HTTP server and a PostgreSQL connection pool. It loads a map of lowercase SHA-256 token digests to user UUIDs from `API_TOKEN_HASHES`.
- [`src/api.ts`](src/api.ts) handles routing, bearer authentication, and JSON validation. The URL supplies the organization ID for project requests.
- [`src/store.ts`](src/store.ts) checks current membership and role in PostgreSQL on every project request. Lists filter by organization ID, and individual reads filter by both organization and project ID. Organization creation writes the organization and its owner membership in a single transaction.
- [`db/schema.sql`](db/schema.sql) defines users, organizations, memberships, and projects. Memberships have an `owner`, `admin`, or `member` role. A deferred foreign key and a unique index enforce one owner per organization. A trigger restricts membership changes to organization owners and prevents removal or demotion of the sole owner.

## Local setup

Use Node.js 24 or newer, npm, and PostgreSQL 13 or newer with the `psql` client. Run the commands from the repository root. The setup examples use PowerShell.

1. Install dependencies.

   ```powershell
   npm.cmd ci
   ```

2. Create a fresh PostgreSQL database. Configure `psql` to target it using `PGHOST`, `PGPORT`, `PGDATABASE`, and `PGUSER`, with authentication supplied through your local PostgreSQL configuration or a password prompt. Apply the schema.

   ```powershell
   psql -X -v ON_ERROR_STOP=1 -f db/schema.sql
   ```

3. Run `psql -X` against the same database and provision a local user. Save the UUID returned by the insert. The `password_hash` value below is a marker for a local user who authenticates with a bearer token. The API does not read this column for authentication.

   ```sql
   INSERT INTO users (email, password_hash)
   VALUES ('local-user@example.test', 'bearer-only')
   RETURNING id;
   ```

4. Set `DATABASE_URL` in the server process environment using your local secret configuration. Generate a bearer token and configure its digest for the user UUID from step 3.

   ```powershell
   $userId = Read-Host 'Provisioned user UUID'
   $token = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
   $digest = $token | node -e "const token = require('node:fs').readFileSync(0, 'utf8').trim(); process.stdout.write(require('node:crypto').createHash('sha256').update(token).digest('hex'))"
   $env:API_TOKEN_HASHES = @{ $digest = $userId } | ConvertTo-Json -Compress
   npm.cmd start
   ```

   Keep the raw token for the HTTP client. The server binds to `127.0.0.1` on port `3000` by default. Set `PORT` to use a different port.

## API endpoints

Send the raw token in `Authorization: Bearer <token>`. For POST requests, send `Content-Type: application/json`. Names are trimmed and must contain 1–200 characters. The optional project description defaults to an empty string and can contain up to 2,000 characters.

| Method and path | Access | Request body | Success response |
| --- | --- | --- | --- |
| `POST /organizations` | Any authenticated, provisioned user. The creator becomes the owner. | `{"name":"Example organization"}` | `201` with `id` and `name` |
| `POST /organizations/:orgId/projects` | Owner or admin of the organization | `{"name":"Example project","description":"Optional text"}` | `201` with the project |
| `GET /organizations/:orgId/projects` | Any member of the organization | — | `200` with an array of projects |
| `GET /organizations/:orgId/projects/:projectId` | Any member of the organization | — | `200` with the project |

Each project includes `id`, `organization_id`, `name`, and `description`. The API returns `401` for missing or invalid credentials, `403` when a member lacks the required role, and `404` when the organization is outside the caller's memberships or the project is absent from the requested organization.

## Tests

Run these commands from the repository root.

| Check | Command | Requirements |
| --- | --- | --- |
| HTTP tests | `npm test` | Uses a test double for the database. |
| Typecheck | `npm run typecheck` | Runs `tsc --noEmit`. |
| PostgreSQL integration tests | `npm run test:postgres` | Set `TEST_DATABASE_URL` in the process environment to a dedicated PostgreSQL test database. The database role must be able to create schemas. The suite creates a temporary schema, applies `db/schema.sql`, and drops the schema when it finishes. |

In Windows PowerShell, use `npm.cmd` in place of `npm` if script execution policy blocks `npm.ps1`.
