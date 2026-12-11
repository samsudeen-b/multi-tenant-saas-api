# Multi-Tenant SaaS API Plan

## Problem and users

Teams need a shared place to manage projects while keeping each organization’s data private. One person can belong to several organizations and have a different role in each. The first version uses Node.js, TypeScript, and PostgreSQL and focuses on organizations, memberships, and projects.

## Organization roles

| Role | Permissions |
| --- | --- |
| Owner | Admin permissions plus adding registered users, changing their roles, and removing them. |
| Admin | View the organization and create, read, update, and delete its projects. |
| Member | View the organization and read its projects. |

Creating an organization makes the creator its owner. Each organization starts with one owner. Ownership transfer is outside the first version, and membership endpoints cannot change or remove the owner.

## Required safeguards

1. Every project lookup, update, or deletion must filter by both `organization_id` and `project_id`. Return `404` for a project from another organization without disclosing its existence.
2. Only an owner may add or remove memberships or change roles. The last owner cannot be removed or demoted. The first implementation exposes no membership management endpoints and protects the sole owner at the database level.
3. Create the organization and its first owner membership in one PostgreSQL transaction. If either write fails, roll back both writes.

## PostgreSQL tables

| Table | Main fields and constraints |
| --- | --- |
| `users` | `id` primary key, unique normalized `email`, `password_hash` |
| `organizations` | `id` primary key, `name`, `owner_user_id`. A deferred foreign key requires the owner's membership at commit. |
| `memberships` | `organization_id` and `user_id` foreign keys that form the primary key, plus `role` restricted to owner, admin, or member. A partial unique index allows at most one owner per organization. |
| `projects` | `id` primary key, `organization_id` required foreign key, `name`, `description`. Index `organization_id` for project lists. |

Create the organization and its owner membership in one transaction. A sign-in token identifies the user. On each organization request, the API checks that user’s current membership and role in the organization named in the URL. Project reads, updates, and deletes filter by both organization ID and project ID when a single project is requested. Project creation takes the organization ID from the authorized URL.

## API endpoints

| Endpoints | Access and purpose |
| --- | --- |
| `POST /auth/register`, `POST /auth/login` | Public. Register an account or sign in for an access token. |
| `GET /organizations`, `POST /organizations` | Signed-in users. List organizations they belong to or create one. |
| `GET /organizations/:orgId` | Organization members. View organization details. |
| `GET /organizations/:orgId/members`, `POST /organizations/:orgId/members` | Owner. List members or add a registered user by email as an admin or member. |
| `PATCH /organizations/:orgId/members/:userId`, `DELETE /organizations/:orgId/members/:userId` | Owner. Switch between admin and member or remove the membership. |
| `GET /organizations/:orgId/projects`, `POST /organizations/:orgId/projects` | Organization members can list projects. Owners and admins can create them. |
| `GET /organizations/:orgId/projects/:projectId`, `PATCH /organizations/:orgId/projects/:projectId`, `DELETE /organizations/:orgId/projects/:projectId` | Organization members can read a project. Owners and admins can update or delete it. |

Return `401` for missing or invalid authentication, `404` for organizations outside the user’s memberships or projects outside the requested organization, and `403` for actions the user’s role does not allow within an organization they belong to.

## Tenant isolation tests

The first implementation includes the schema, `POST /organizations`, and project create, list, and read. Registration, sign-in, membership management, and the remaining routes are planned work. Test the first release with pre-provisioned users and credentials and exercise the database safeguards directly.

Run HTTP integration tests against a test PostgreSQL database with two organizations and separate projects. Include one user who is an admin in organization A and a member in organization B.

- **Lists stay scoped.** A user who belongs only to A sees only A in the organization list. The shared user sees both organizations, and each project list shows only that organization’s projects.
- **Non-members cannot access an organization.** An A-only user gets `404` when requesting B’s details, listing or creating projects in B, or managing B’s memberships.
- **Project IDs cannot cross organization boundaries.** An A admin gets `404` when reading, updating, or deleting a B project through A’s URL. Verify B’s project still exists with its original values. Submit B’s `organization_id` in an A project creation request and verify the request is rejected and neither organization gains a project.
- **Roles stay scoped.** The shared user can create, update, and delete projects in A and can read projects in B. Each write in B returns `403`. Admins and members also get `403` on owner-only membership endpoints in their own organization.
- **Access changes take effect on the next request.** After an owner downgrades an admin to member, the same token still permits reads but writes return `403`. After removal, that token gets `404` for the organization and the organization disappears from the list.

## Running the first implementation

Use Node.js 24 or newer and PostgreSQL 13 or newer. Run `npm install`, apply `db/schema.sql` to a fresh database, and provision users in `users`. For each user, generate a random 32-byte base64url bearer token and place its lowercase SHA-256 hex digest in `API_TOKEN_HASHES`, a JSON object mapping digests to user IDs. Set `DATABASE_URL` and run `npm start`. Only the trusted API should have the database credentials that can establish the authenticated actor used by the membership trigger.

Run `npm test` for the HTTP checks. Set `TEST_DATABASE_URL` to a test database with schema creation privileges and run `npm run test:postgres` for the integration suite. It creates and drops its own test schema.
