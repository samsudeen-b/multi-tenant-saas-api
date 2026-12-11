import { setTimeout as delay } from 'node:timers/promises';
import { randomToken, tokenHash } from './tokens.ts';

export interface Connection {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    values?: string[],
  ): Promise<{ rows: Row[] }>;
  release(error?: Error): void;
}

export interface Database {
  connect(): Promise<Connection>;
}

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export async function query<Row extends Record<string, unknown>>(database: Database, sql: string, values: string[]) {
  const connection = await database.connect();
  try {
    return await connection.query<Row>(sql, values);
  } finally {
    connection.release();
  }
}

export async function transaction<T>(database: Database, work: (connection: Connection) => Promise<T>): Promise<T> {
  const connection = await database.connect();
  let unusable: Error | undefined;
  try {
    await connection.query('BEGIN');
    const result = await work(connection);
    await connection.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await connection.query('ROLLBACK');
    } catch {
      unusable = new Error('Could not roll back the transaction');
    }
    throw error;
  } finally {
    connection.release(unusable);
  }
}

export function createOrganization(database: Database, userId: string, name: string) {
  return transaction(database, async (connection) => {
    const user = await connection.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE', [userId]);
    if (!user.rows.length) throw new HttpError(401, 'Authentication required');

    // The trigger uses the authenticated actor for this transaction only.
    await connection.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const { rows: [organization] } = await connection.query<{ id: string; name: string }>(
      'INSERT INTO organizations (name, owner_user_id) VALUES ($1, $2) RETURNING id, name',
      [name, userId],
    );
    await connection.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')",
      [organization.id, userId],
    );
    return organization;
  });
}

export async function requireMembership(connection: Connection, userId: string, orgId: string) {
  const { rows: [membership] } = await connection.query<{ role: string }>(
    'SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2 FOR SHARE',
    [orgId, userId],
  );
  if (!membership) throw new HttpError(404, 'Organization not found');
  return membership;
}

type AssignableRole = 'admin' | 'member';

type MembershipAction =
  | { kind: 'list' }
  | { kind: 'changeRole'; memberId: string; role: AssignableRole }
  | { kind: 'remove'; memberId: string };

export function manageMemberships(database: Database, userId: string, orgId: string, action: MembershipAction) {
  return transaction(database, async (connection) => {
    const membership = await requireMembership(connection, userId, orgId);
    if (membership.role !== 'owner') throw new HttpError(403, 'Membership management requires an owner');

    if (action.kind === 'list') {
      const { rows } = await connection.query(
        'SELECT organization_id, user_id, role FROM memberships WHERE organization_id = $1 ORDER BY user_id',
        [orgId],
      );
      return rows;
    }

    // The database permits only one owner, which is the requester on this path.
    if (action.memberId.toLowerCase() === userId) throw new HttpError(409, 'The last owner cannot be changed or removed');

    await connection.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const { rows: [changed] } = action.kind === 'changeRole'
      ? await connection.query(
        `UPDATE memberships SET role = $3 WHERE organization_id = $1 AND user_id = $2
         RETURNING organization_id, user_id, role`,
        [orgId, action.memberId, action.role],
      )
      : await connection.query(
        'DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2 RETURNING user_id',
        [orgId, action.memberId],
      );
    if (!changed) throw new HttpError(404, 'Member not found');
    return changed;
  });
}

export function createInvitation(database: Database, userId: string, orgId: string, email: string, role: AssignableRole) {
  return transaction(database, async (connection) => {
    const membership = await requireMembership(connection, userId, orgId);
    if (membership.role !== 'owner') throw new HttpError(403, 'Invitation creation requires an owner');

    const { rows: [invitee] } = await connection.query<{ id: string }>(
      "SELECT id FROM users WHERE email = $1 AND password_hash <> 'bearer-only' FOR NO KEY UPDATE",
      [email],
    );
    if (!invitee) throw new HttpError(404, 'Registered user not found');

    const { rows: [existing] } = await connection.query(
      'SELECT 1 FROM memberships WHERE organization_id = $1 AND user_id = $2', [orgId, invitee.id],
    );
    if (existing) throw new HttpError(409, 'User is already a member');

    const token = randomToken();
    const { rows: [invitation] } = await connection.query<{ expires_at: Date }>(
      `INSERT INTO organization_invitations (token_hash, organization_id, invitee_user_id, email, role, invited_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + interval '24 hours') RETURNING expires_at`,
      [tokenHash(token), orgId, invitee.id, email, role, userId],
    );
    return { token, expires_at: invitation.expires_at };
  });
}

export function acceptInvitation(database: Database, userId: string, orgId: string, token: string) {
  return transaction(database, async (connection) => {
    const hash = tokenHash(token);
    const unavailable = new HttpError(404, 'Invitation not found');

    // Issuance and redemption lock the recipient before touching any invitations.
    const { rows: [invitee] } = await connection.query(
      'SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId],
    );
    if (!invitee) throw unavailable;

    const { rows: [invitation] } = await connection.query<{ invited_by: string; role: AssignableRole }>(
      `SELECT invitation.invited_by, invitation.role
       FROM organization_invitations AS invitation
       JOIN users AS invitee ON invitee.id = invitation.invitee_user_id AND invitee.email = invitation.email
       WHERE invitation.token_hash = $1 AND invitation.organization_id = $2 AND invitee.id = $3
       FOR UPDATE OF invitation`,
      [hash, orgId, userId],
    );
    if (!invitation) throw unavailable;

    // Check the clock after acquiring the row lock, including time spent waiting for it.
    const { rows: [claimed] } = await connection.query(
      'DELETE FROM organization_invitations WHERE token_hash = $1 AND expires_at > clock_timestamp() RETURNING token_hash',
      [hash],
    );
    if (!claimed) throw unavailable;

    // Redeem the stored owner's grant through the existing membership trigger.
    await connection.query("SELECT set_config('app.user_id', $1, true)", [invitation.invited_by]);
    const { rows: [membership] } = await connection.query(
      `INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (organization_id, user_id) DO NOTHING RETURNING organization_id, user_id, role`,
      [orgId, userId, invitation.role],
    );
    if (!membership) throw new HttpError(409, 'User is already a member');
    await connection.query(
      'DELETE FROM organization_invitations WHERE organization_id = $1 AND invitee_user_id = $2',
      [orgId, userId],
    );
    return membership;
  });
}

type ProjectAction =
  | { kind: 'list' }
  | { kind: 'read'; projectId: string }
  | { kind: 'create'; name: string; description: string };

export const freeProjectLimit = 3;
export const proProjectLimit = 25;

const billingAdmissions = new WeakMap<Database, { active: number; waiting: Array<() => void> }>();
class OrganizationBusy extends Error {}

function billingDeadlineError() {
  return new HttpError(503, 'Organization billing is busy. Please retry.');
}

function remainingBillingTime(deadline: number) {
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw billingDeadlineError();
  return remaining;
}

async function admitBilling<T>(database: Database, deadline: number, work: () => Promise<T>) {
  const remaining = remainingBillingTime(deadline);
  let admission = billingAdmissions.get(database);
  if (!admission) {
    admission = { active: 0, waiting: [] };
    billingAdmissions.set(database, admission);
  }
  const { waiting } = admission;
  if (admission.active >= 2) {
    if (waiting.length >= 32) throw new HttpError(503, 'Billing is busy. Please retry.');
    await new Promise<void>((resolve, reject) => {
      const resume = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(resume), 1);
        reject(billingDeadlineError());
      }, Math.ceil(remaining));
      waiting.push(resume);
    });
  } else {
    admission.active++;
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else admission.active--;
  }
}

export async function billingTransaction<T>(database: Database, work: (connection: Connection, deadline: number) => Promise<T>) {
  // A failed NOWAIT acquisition has rolled back and released its connection before retrying.
  const deadline = performance.now() + 1_000;
  const billingDatabase: Database = {
    async connect() {
      remainingBillingTime(deadline);
      const connection = await database.connect();
      if (performance.now() < deadline) return connection;
      connection.release();
      throw billingDeadlineError();
    },
  };
  for (;;) {
    try {
      return await admitBilling(database, deadline, () => transaction(billingDatabase, (connection) => {
        remainingBillingTime(deadline);
        return work(connection, deadline);
      }));
    } catch (error) {
      if (!(error instanceof OrganizationBusy)) throw error;
      await delay(Math.min(25, remainingBillingTime(deadline)));
    }
  }
}

export async function lockOrganization(connection: Connection, orgId: string, deadline: number) {
  remainingBillingTime(deadline);
  try {
    await connection.query('SELECT id FROM organizations WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [orgId]);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '55P03') throw new OrganizationBusy();
    throw error;
  }
}

export function accessProjects(database: Database, userId: string, orgId: string, action: ProjectAction,
  hasPro: (connection: Connection, orgId: string) => Promise<boolean>) {
  const work = async (connection: Connection, deadline: number) => {
    const membership = await requireMembership(connection, userId, orgId);

    switch (action.kind) {
      case 'list': {
        const { rows } = await connection.query(
          'SELECT id, organization_id, name, description FROM projects WHERE organization_id = $1 ORDER BY id',
          [orgId],
        );
        return rows;
      }
      case 'read': {
        const { rows: [project] } = await connection.query(
          'SELECT id, organization_id, name, description FROM projects WHERE organization_id = $1 AND id = $2',
          [orgId, action.projectId],
        );
        if (!project) throw new HttpError(404, 'Project not found');
        return project;
      }
      case 'create': {
        if (membership.role !== 'owner' && membership.role !== 'admin') {
          throw new HttpError(403, 'Project creation requires an owner or admin');
        }
        await lockOrganization(connection, orgId, deadline);
        const { rows: [{ count }] } = await connection.query<{ count: number }>(
          'SELECT count(*)::integer AS count FROM projects WHERE organization_id = $1', [orgId],
        );
        if (count >= proProjectLimit || (count >= freeProjectLimit && !await hasPro(connection, orgId))) {
          throw new HttpError(409, 'Organization project limit reached');
        }
        const { rows: [project] } = await connection.query(
          `INSERT INTO projects (organization_id, name, description) VALUES ($1, $2, $3)
           RETURNING id, organization_id, name, description`,
          [orgId, action.name, action.description],
        );
        return project;
      }
    }
  };
  return action.kind === 'create'
    ? billingTransaction(database, work)
    : transaction(database, (connection) => work(connection, Infinity));
}
