# Multi-Tenant SaaS API Plan

Milestone 3 adds test-mode organization billing to the authentication, organization, invitation, membership, and tenant-scoped project API.

## Authentication

| Endpoint | Behavior |
| --- | --- |
| `POST /auth/register` | Creates a user with a unique normalized email and a randomly salted scrypt password hash. Returns `201` with the account ID and email or `409` for a duplicate email. |
| `POST /auth/login` | Checks the password and returns `200` with a random bearer token and its expiry. Unknown emails and incorrect passwords receive the same `401` response. |

PostgreSQL stores each token's SHA-256 digest, user ID, and expiration time. Tokens expire 24 hours after sign-in. Protected requests check the token against PostgreSQL and return `401` when it is missing, invalid, or expired.

After validation and before password derivation, an atomic Redis Lua script enforces separate per-IP budgets of 5 registrations and 10 logins per 60 seconds. Each operation shares its budget across the original and `/v1` routes and across API instances using the same Redis database. The first valid attempt starts the window. `429` includes `Retry-After` with the remaining seconds rounded up. The TCP peer determines the client IP by default. An explicitly configured direct proxy can supply its immediate client's IP as the rightmost `X-Forwarded-For` value.

Redis errors and timeouts fail closed for registration and login with `503` and `Retry-After: 1`. After the Redis check, registration and login still share two active request slots and eight waiting slots per server. A full queue also returns `503` and `Retry-After: 1`. Login still runs a dummy password derivation for unknown accounts.

The Redis instance must use `maxmemory-policy noeviction`. Eviction can remove a live counter early and allow extra attempts by starting a fresh window. Do not use an eviction-enabled Redis instance for this limiter. Run `redis-cli CONFIG GET maxmemory-policy` against the deployment's Redis instance and verify that it returns `noeviction`. See the [Redis deployment requirements](README.md#redis-deployment-requirements).

Session cleanup runs at startup and every minute. Each run deletes up to 1,000 expired rows using the expiry index. Requests reject expired tokens even while their rows still exist.

During a Milestone 1 upgrade, operators set passwords for existing `bearer-only` accounts with `src/setup-legacy-password.ts`. The command takes the UUID and reads the password from stdin. It replaces the placeholder once and preserves the user's ID and memberships. Operators set passwords and verify access on the new API before retiring old tokens. See [the upgrade steps](README.md#upgrade-from-milestone-1).

## Organizations and projects

| Endpoint | Access |
| --- | --- |
| `POST /organizations` | Any authenticated user. The creator becomes the owner in the same transaction as organization creation. |
| `POST /organizations/:orgId/projects` | Current owner or admin of the organization. |
| `GET /organizations/:orgId/projects` | Any current member of the organization. |
| `GET /organizations/:orgId/projects/:projectId` | Any current member of the organization. The lookup matches both organization ID and project ID. |

Every project request checks the current membership and role in PostgreSQL. Missing membership and out-of-scope project IDs return `404`. A member who lacks permission to create a project receives `403`. Role changes and removals take effect on subsequent requests with the same token after the change commits.

## Invitations

| Endpoint | Behavior |
| --- | --- |
| `POST /organizations/:orgId/invitations` | The current owner invites a registered email as `admin` or `member`. Returns `201` with a random token and its 24-hour expiry. |
| `POST /organizations/:orgId/invitations/accept` | The addressed user signs in and submits the token in the JSON body. Returns `200` with the membership. |

The creation response is the only time the raw token is returned. The owner shares it privately with the invitee for local testing. See [the local invitation flow](README.md#try-invitations-locally).

Issuance and acceptance serialize on the recipient's account row. Acceptance locks the invitation by digest, organization, and signed-in account with the matching email, then checks expiry. The same transaction creates the membership and deletes all outstanding invitations for the account in that organization. A failed insert rolls back the deletion. Concurrent requests can create only one membership, and earlier invitations cannot restore access after membership removal.

Invitation cleanup runs at startup and every minute. Each run deletes up to 1,000 expired invitations using the expiry index. Acceptance rejects expired invitations before cleanup runs.

## Membership management

| Endpoint | Behavior |
| --- | --- |
| `GET /organizations/:orgId/members` | Returns `200` with the organization's memberships, including the owner, sorted by user ID. |
| `PATCH /organizations/:orgId/members/:userId` | Assigns `admin` or `member` and returns `200` with the updated membership. |
| `DELETE /organizations/:orgId/members/:userId` | Removes the membership and returns `204`. |

Each operation requires the caller's current `owner` role in the named organization. Admins and members receive `403`. Callers without a membership and mutation targets absent from the named organization receive `404`. PATCH and DELETE return `409` for the sole owner. Ownership transfer is deferred.

Role changes and removals apply on subsequent requests as soon as the transaction commits. The user's bearer token continues to work in their other organizations. The existing trigger and constraints protect ownership, so no schema migration is required.

## Milestone 3 organization billing

Pro is the single paid organization plan. It uses one recurring monthly Stripe test-mode Price and allows exactly 25 projects per organization. Organizations without an eligible subscription can create up to 3 projects. At either limit, project creation returns `409`. Existing projects remain readable after a downgrade, including when an organization already exceeds its new limit. Concurrent creation requests share the same organization limit.

| Endpoint | Access and behavior |
| --- | --- |
| `POST /organizations/:orgId/billing/checkout` | Current owner. Starts or reuses a Stripe test Checkout session and returns its URL. |
| `GET /organizations/:orgId/billing` | Current owner. Returns the effective plan, subscription status, and project limit. |
| `POST /billing/stripe/webhook` | Stripe test-mode deliveries with a valid signature over the raw body. |

Pro requires an active subscription for the configured Price with a paid latest invoice and a current billing period. Failed payments, paused collection, and ended subscriptions fall back to the free limit. Scheduled cancellation retains Pro through the paid period while Stripe still reports the subscription as active. Checkout redirects have no effect on access. The API reconciles against current Stripe state under a per-organization lock so duplicate and out-of-order deliveries cannot replay an older subscription snapshot. Paid-dependent project creation checks current Stripe state and fails closed if verification is unavailable.

## PostgreSQL tables

| Table | Main fields and constraints |
| --- | --- |
| `users` | UUID primary key, unique normalized `email`, salted `password_hash`. |
| `auth_tokens` | SHA-256 digest primary key, `user_id` foreign key, `expires_at` timestamp. An index on expiry and digest supports bounded cleanup. |
| `organizations` | UUID primary key, `name`, `owner_user_id`. A deferred foreign key requires the owner's membership at commit. |
| `memberships` | Organization and user foreign keys form the primary key. Roles are `owner`, `admin`, and `member`. A partial unique index limits each organization to one owner. A trigger restricts membership changes to the owner and prevents removal or demotion of the sole owner. |
| `organization_invitations` | SHA-256 digest primary key, organization, invitee account and email, issuing owner, `admin` or `member` role, and expiration timestamp. Indexes support recipient-scoped invalidation and bounded cleanup. |
| `projects` | UUID primary key, `organization_id` foreign key, `name`, and `description`. An index supports organization-scoped lists. |
| `organization_billing` | Organization primary key, unique Stripe test customer and current subscription IDs, last observed subscription status, and the current Checkout attempt and session. |
| `stripe_processed_events` | Stripe event ID primary key and processing time. A delivery and its billing update commit in the same transaction. |

## Verification

- `npm test` checks HTTP authentication, organization and project routes, invitation behavior, and membership authorization, last-owner protection, and tenant isolation with a database test double.
- `npm run test:postgres` checks authentication and session persistence, ownership safeguards, and tenant isolation using real sign-ins. Membership cases exercise owner-only listing and mutation, last-owner protection, and same-token access after promotion, demotion, and removal in one organization. Invitation cases cover owner and recipient checks, digest-only storage, expiry before bounded cleanup, role enforcement, sibling invalidation after membership removal, rollback on a failed membership insert, and concurrent acceptance.
- `npm run typecheck` checks the API and tests with TypeScript.
- `npm run test:redis` checks atomic admission under concurrency across API instances, shared budgets across route versions, expiry, and behavior after a Redis disconnect and reconnect.
- Billing HTTP tests exercise raw signature verification, test-mode enforcement, and owner-only tenant access. PostgreSQL billing tests use a simulated Stripe API and cover Checkout retries, event deduplication and rollback, payment failure and recovery, cancellation and stale events, and project limits across API instances. Credentialed Stripe verification uses the [sandbox walkthrough](README.md#verify-a-credentialed-sandbox-flow).

See [README.md](README.md) for local setup, schema migration, and test database configuration.
