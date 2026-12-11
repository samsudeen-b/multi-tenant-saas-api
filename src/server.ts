import pg from 'pg';
import { createApi } from './api.ts';
import { createAuthRedisClient, createRedisAuthRateLimiter } from './auth-rate-limit.ts';
import { startExpiredTokenCleanup } from './session-cleanup.ts';
import { createStripeBilling } from './stripe.ts';

class StartupConfigurationError extends Error {}

function configure<T>(name: string, setup: () => T): T {
  try {
    return setup();
  } catch {
    // Driver and URL parser errors can include the original connection string.
    throw new StartupConfigurationError(`Invalid ${name} configuration`);
  }
}

function start() {
  const { DATABASE_URL, REDIS_URL, TRUSTED_PROXY_IPS, STAGING_RELEASE_ID, PORT = '3000' } = process.env;
  if (!DATABASE_URL) throw new StartupConfigurationError('Set DATABASE_URL before starting the API');
  if (!REDIS_URL) throw new StartupConfigurationError('Set REDIS_URL before starting the API');
  const port = Number(PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new StartupConfigurationError('Invalid PORT configuration');
  if (STAGING_RELEASE_ID !== undefined && !/^[0-9a-f]{40}\.[A-Za-z0-9]{8}$/.test(STAGING_RELEASE_ID)) {
    throw new StartupConfigurationError('Invalid STAGING_RELEASE_ID configuration');
  }

  const stripe = configure('Stripe', () => createStripeBilling(process.env));
  const pool = configure('DATABASE_URL', () => {
    // Pool defers parsing until its first connection. Validate without opening one.
    new pg.Client({ connectionString: DATABASE_URL });
    return new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
  });
  pool.on('error', () => console.error('Idle PostgreSQL connection error'));
  const redis = configure('REDIS_URL', () => createAuthRedisClient(REDIS_URL));
  const server = configure('TRUSTED_PROXY_IPS', () => createApi(pool, {
    authRateLimiter: createRedisAuthRateLimiter(redis),
    trustedProxyIps: TRUSTED_PROXY_IPS?.trim() ? TRUSTED_PROXY_IPS.split(',').map((address) => address.trim()) : [],
    stripe,
    stagingReleaseId: STAGING_RELEASE_ID,
  }));
  redis.on('error', () => console.error('Auth rate limit Redis connection error'));
  server.once('error', () => {
    console.error('API could not listen');
    if (redis.isOpen) redis.destroy();
    process.exitCode = 1;
  });
  server.once('close', () => {
    if (redis.isOpen) redis.destroy();
  });
  server.listen(port, '127.0.0.1', () => {
    void redis.connect().catch(() => {
      if (server.listening) console.error('Auth rate limit Redis connection ended');
    });
    server.once('close', startExpiredTokenCleanup(pool));
    console.log(`API listening on http://127.0.0.1:${port}`);
  });
}

try {
  start();
} catch (error) {
  console.error(error instanceof StartupConfigurationError ? error.message : 'API startup failed');
  process.exitCode = 1;
}
