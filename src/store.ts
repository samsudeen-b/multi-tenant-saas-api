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

async function transaction<T>(database: Database, work: (connection: Connection) => Promise<T>): Promise<T> {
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

type ProjectAction =
  | { kind: 'list' }
  | { kind: 'read'; projectId: string }
  | { kind: 'create'; name: string; description: string };

export function accessProjects(database: Database, userId: string, orgId: string, action: ProjectAction) {
  return transaction(database, async (connection) => {
    const { rows: [membership] } = await connection.query<{ role: string }>(
      'SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2 FOR SHARE',
      [orgId, userId],
    );
    if (!membership) throw new HttpError(404, 'Organization not found');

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
        const { rows: [project] } = await connection.query(
          `INSERT INTO projects (organization_id, name, description) VALUES ($1, $2, $3)
           RETURNING id, organization_id, name, description`,
          [orgId, action.name, action.description],
        );
        return project;
      }
    }
  });
}
