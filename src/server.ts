import pg from 'pg';
import { createApi } from './api.ts';
import { startExpiredTokenCleanup } from './session-cleanup.ts';

const { DATABASE_URL, PORT = '3000' } = process.env;
if (!DATABASE_URL) throw new Error('Set DATABASE_URL before starting the API');

const pool = new pg.Pool({ connectionString: DATABASE_URL });
pool.on('error', (error) => console.error('Idle PostgreSQL connection error', error));
const server = createApi(pool);
server.listen(Number(PORT), '127.0.0.1', () => {
  server.once('close', startExpiredTokenCleanup(pool));
  console.log(`API listening on http://127.0.0.1:${PORT}`);
});
