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

export function startExpiredTokenCleanup(database: Database) {
  let running = false;
  async function cleanUp() {
    if (running) return;
    running = true;
    try {
      await deleteExpiredTokens(database);
    } catch (error) {
      console.error('Expired session cleanup failed', error);
    } finally {
      running = false;
    }
  }

  void cleanUp();
  const timer = setInterval(cleanUp, cleanupIntervalMs).unref();
  return () => clearInterval(timer);
}
