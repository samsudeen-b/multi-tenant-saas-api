import pg from 'pg';
import { hashPassword, readPassword } from './auth.ts';
import { HttpError, isUuid, query } from './store.ts';

async function setLegacyPassword() {
  const [userId, ...extra] = process.argv.slice(2);
  const connectionString = process.env.DATABASE_URL;
  if (!userId || !isUuid(userId) || extra.length || !connectionString || process.stdin.isTTY) {
    throw new HttpError(400, 'Set DATABASE_URL and pass a user UUID as the only argument and a UTF-8 password through stdin.');
  }

  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 258) throw new HttpError(400, 'Password must contain 15 to 128 characters');
  }
  const hash = await hashPassword(readPassword(input.replace(/\r?\n$/, '')));
  const pool = new pg.Pool({ connectionString });
  try {
    const { rows } = await query(pool,
      "UPDATE users SET password_hash = $2 WHERE id = $1 AND password_hash = 'bearer-only' RETURNING id",
      [userId, hash],
    );
    if (!rows.length) throw new HttpError(409, 'No user with that UUID has a bearer-only password placeholder.');
    console.log(`Password set for user ${userId}.`);
  } finally {
    await pool.end();
  }
}

try {
  await setLegacyPassword();
} catch (error) {
  console.error(error instanceof HttpError ? error.message : 'Could not set the legacy password. Check the database connection and permissions.');
  process.exitCode = 1;
}
