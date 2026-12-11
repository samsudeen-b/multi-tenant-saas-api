import pg from 'pg';
import { createApi } from './api.ts';
import { createAuthRedisClient, createRedisAuthRateLimiter } from './auth-rate-limit.ts';
import { startExpiredTokenCleanup } from './session-cleanup.ts';

const { DATABASE_URL, REDIS_URL, TRUSTED_PROXY_IPS, PORT = '3000' } = process.env;
if (!DATABASE_URL) throw new Error('Set DATABASE_URL before starting the API');
if (!REDIS_URL) throw new Error('Set REDIS_URL before starting the API');

const pool = new pg.Pool({ connectionString: DATABASE_URL });
pool.on('error', (error) => console.error('Idle PostgreSQL connection error', error));
const redis = createAuthRedisClient(REDIS_URL);
const server = createApi(pool, {
  authRateLimiter: createRedisAuthRateLimiter(redis),
  trustedProxyIps: TRUSTED_PROXY_IPS?.trim() ? TRUSTED_PROXY_IPS.split(',').map((address) => address.trim()) : [],
});
redis.on('error', (error) => console.error('Auth rate limit Redis connection error', error));
void redis.connect().catch((error) => {
  if (server.listening) console.error('Auth rate limit Redis connection ended', error);
});
server.once('close', () => {
  if (redis.isOpen) redis.destroy();
});
server.listen(Number(PORT), '127.0.0.1', () => {
  server.once('close', startExpiredTokenCleanup(pool));
  console.log(`API listening on http://127.0.0.1:${PORT}`);
});
