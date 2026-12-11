import type { IncomingMessage } from 'node:http';
import { isIP, SocketAddress } from 'node:net';
import { createClient } from 'redis';

export type AuthRateLimiter = (operation: 'register' | 'login', address: string) => Promise<number>;

const authRatePolicy = { register: 5, login: 10, windowMs: 60_000 };

// Zero admits the request. A positive result is the remaining wait in milliseconds.
const consumeAttempt = `
local count = redis.call('GET', KEYS[1])
if not count then
  redis.call('SET', KEYS[1], 1, 'PX', ARGV[2])
  return 0
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  return redis.error_reply('Auth rate limit key has no expiry')
end
if tonumber(count) < tonumber(ARGV[1]) then
  redis.call('INCR', KEYS[1])
  return 0
end
return math.max(1, ttl)
`;

export function createAuthRedisClient(url: string) {
  return createClient({
    url,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 256,
    socket: { connectTimeout: 1000 },
    commandOptions: { timeout: 1000, rejectInFlight: true },
  });
}

export function createRedisAuthRateLimiter(
  redis: Pick<ReturnType<typeof createAuthRedisClient>, 'eval'>,
  policy = authRatePolicy,
): AuthRateLimiter {
  return async (operation, address) => {
    const wait = await redis.eval(consumeAttempt, {
      keys: [`saas:auth:rate:v1:${operation}:${address}`],
      arguments: [String(policy[operation]), String(policy.windowMs)],
    });
    if (typeof wait !== 'number' || !Number.isSafeInteger(wait) || wait < 0) {
      throw new Error('Invalid Redis rate limit response');
    }
    return wait;
  };
}

function normalizeAddress(address: string) {
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6 || address.includes('%')) return undefined;
  const normalized = new SocketAddress({ address, family: 'ipv6' }).address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  return mapped ? mapped[1] : normalized;
}

export function authClientAddress(trustedProxyIps: readonly string[]) {
  const trusted = new Set(trustedProxyIps.map((address) => {
    const normalized = normalizeAddress(address);
    if (!normalized) throw new Error('TRUSTED_PROXY_IPS must contain valid IP addresses');
    return normalized;
  }));

  return (request: IncomingMessage) => {
    const peer = normalizeAddress(request.socket.remoteAddress ?? '');
    if (!peer) return 'unknown';
    if (!trusted.has(peer)) return peer;

    // The explicitly trusted direct proxy must append the IP of its own client or replace the header.
    const forwarded = request.headers['x-forwarded-for'];
    if (typeof forwarded !== 'string') return peer;
    const rightmost = forwarded.slice(forwarded.lastIndexOf(',') + 1).trim();
    return (rightmost && normalizeAddress(rightmost)) || peer;
  };
}
