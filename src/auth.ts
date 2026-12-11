import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { HttpError, query } from './store.ts';
import type { Database } from './store.ts';

const passwordHashFormat = /^scrypt-v1\$([0-9a-f]{32})\$([0-9a-f]{64})$/;
const dummySalt = randomBytes(16);
const dummyKey = Buffer.alloc(32);

function passwordKey(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 ** 2 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function readPassword(password: unknown, minimum = 15): string {
  const length = typeof password === 'string' && password.length <= 256 ? [...password].length : 0;
  if (typeof password !== 'string' || !password.isWellFormed() || length < minimum || length > 128) {
    throw new HttpError(400, `Password must contain ${minimum} to 128 characters`);
  }
  return password;
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await passwordKey(password, salt);
  return `scrypt-v1$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function register(database: Database, email: string, password: string) {
  const hash = await hashPassword(password);
  const { rows: [user] } = await query<{ id: string; email: string }>(database,
    'INSERT INTO users (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id, email',
    [email, hash],
  );
  if (!user) throw new HttpError(409, 'Email is already registered');
  return user;
}

export async function login(database: Database, email: string, password: string) {
  const { rows: [user] } = await query<{ id: string; password_hash: string }>(database,
    'SELECT id, password_hash FROM users WHERE email = $1', [email],
  );
  const encoded = user && passwordHashFormat.exec(user.password_hash);
  // Keep the password derivation cost for unknown accounts and legacy placeholder hashes.
  const key = await passwordKey(password, encoded ? Buffer.from(encoded[1], 'hex') : dummySalt);
  const matches = timingSafeEqual(key, encoded ? Buffer.from(encoded[2], 'hex') : dummyKey);
  if (!encoded || !matches) throw new HttpError(401, 'Invalid email or password');

  const token = randomBytes(32).toString('base64url');
  const { rows: [session] } = await query<{ expires_at: Date }>(database,
    `INSERT INTO auth_tokens (token_hash, user_id, expires_at)
     VALUES ($1, $2, statement_timestamp() + interval '24 hours') RETURNING expires_at`,
    [tokenHash(token), user.id],
  );
  return { token, expires_at: session.expires_at };
}

export async function authenticate(database: Database, token: string) {
  const { rows: [session] } = await query<{ user_id: string }>(database,
    'SELECT user_id FROM auth_tokens WHERE token_hash = $1 AND expires_at > statement_timestamp()',
    [tokenHash(token)],
  );
  return session?.user_id;
}
