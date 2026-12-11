import pg from 'pg';
import { createApi } from './api.ts';
import { isUuid } from './store.ts';

const { DATABASE_URL, API_TOKEN_HASHES, PORT = '3000' } = process.env;
if (!DATABASE_URL || !API_TOKEN_HASHES) {
  throw new Error('Set DATABASE_URL and API_TOKEN_HASHES before starting the API');
}

const credentials: unknown = JSON.parse(API_TOKEN_HASHES);
if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
  throw new Error('API_TOKEN_HASHES must be a JSON object mapping token digests to user IDs');
}
const usersByTokenHash = new Map<string, string>();
for (const [hash, userId] of Object.entries(credentials)) {
  if (!/^[0-9a-f]{64}$/.test(hash) || typeof userId !== 'string' || !isUuid(userId)) {
    throw new Error('API_TOKEN_HASHES entries require a lowercase SHA-256 digest and a user UUID');
  }
  usersByTokenHash.set(hash, userId);
}

const pool = new pg.Pool({ connectionString: DATABASE_URL });
pool.on('error', (error) => console.error('Idle PostgreSQL connection error', error));
createApi(pool, usersByTokenHash).listen(Number(PORT), '127.0.0.1', () => {
  console.log(`API listening on http://127.0.0.1:${PORT}`);
});
