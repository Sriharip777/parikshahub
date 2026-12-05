import { Redis } from 'ioredis';

/**
 * Redis client. family 0 resolves both IPv4 and IPv6, which cloud private
 * networks (Railway) need; locally it changes nothing.
 */
export function redisClient(url: string, opts: { lazyConnect?: boolean } = {}): Redis {
  const r = new Redis(url, { maxRetriesPerRequest: 2, family: 0, ...opts });
  r.on('error', () => undefined);
  return r;
}
