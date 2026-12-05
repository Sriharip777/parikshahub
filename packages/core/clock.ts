import type { Redis } from 'ioredis';

const OFFSET_KEY = 'ph:clock:offset_ms';

/**
 * The platform's notion of "now". Every deadline and the publication
 * minute read time from here, never from Date.now() directly, so tests
 * can move time forward without waiting.
 *
 * The offset is shared through Redis so all services and workers agree.
 * If Redis is unreachable we fall back to the last offset we saw rather
 * than failing the request.
 */
export class Clock {
  private lastOffset = 0;

  constructor(private readonly redis: Redis) {}

  async now(): Promise<Date> {
    try {
      const raw = await this.redis.get(OFFSET_KEY);
      this.lastOffset = raw ? Number(raw) : 0;
    } catch {
      // keep lastOffset
    }
    return new Date(Date.now() + this.lastOffset);
  }

  async advance(ms: number): Promise<Date> {
    await this.redis.incrby(OFFSET_KEY, Math.trunc(ms));
    return this.now();
  }

  async set(at: Date): Promise<Date> {
    await this.redis.set(OFFSET_KEY, String(at.getTime() - Date.now()));
    return this.now();
  }

  async reset(): Promise<void> {
    await this.redis.del(OFFSET_KEY);
  }
}
