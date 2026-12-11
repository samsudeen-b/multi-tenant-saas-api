import { query } from './store.ts';
import type { Database } from './store.ts';

export const expiredTokenBatchSize = 1000;
const cleanupIntervalMs = 60_000;

export async function deleteExpiredTokens(database: Database) {
  const { rows } = await query(database,
    `WITH expired AS (
       SELECT token_hash FROM auth_tokens
       WHERE expires_at <= statement_timestamp()
       ORDER BY expires_at, token_hash
       LIMIT $1 FOR UPDATE SKIP LOCKED
     )
     DELETE FROM auth_tokens AS token USING expired
     WHERE token.token_hash = expired.token_hash
     RETURNING token.token_hash`,
    [String(expiredTokenBatchSize)],
  );
  return rows.length;
}

export async function deleteExpiredInvitations(database: Database) {
  const { rows: [result] } = await query<{ deleted: number }>(database,
    `WITH expired AS (
       SELECT token_hash FROM organization_invitations
       WHERE expires_at <= statement_timestamp()
       ORDER BY expires_at, token_hash
       LIMIT $1 FOR UPDATE SKIP LOCKED
     ), deleted AS (
       DELETE FROM organization_invitations AS invitation USING expired
       WHERE invitation.token_hash = expired.token_hash
       RETURNING 1
     )
     SELECT count(*)::int AS deleted FROM deleted`,
    [String(expiredTokenBatchSize)],
  );
  return result.deleted;
}

export function startExpiredTokenCleanup(database: Database) {
  let running = false;
  async function cleanUp() {
    if (running) return;
    running = true;
    try {
      const [sessions, invitations] = await Promise.allSettled([
        deleteExpiredTokens(database),
        deleteExpiredInvitations(database),
      ]);
      if (sessions.status === 'rejected') console.error('Expired session cleanup failed', sessions.reason);
      if (invitations.status === 'rejected') console.error('Expired invitation cleanup failed');
    } finally {
      running = false;
    }
  }

  void cleanUp();
  const timer = setInterval(cleanUp, cleanupIntervalMs).unref();
  return () => clearInterval(timer);
}
