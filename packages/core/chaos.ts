import type { Redis } from 'ioredis';
import { logger } from './logger';

/**
 * Fault injection for workers, driven through Redis so the scenario runner
 * can kill "a worker halfway" from anywhere (including inside a container).
 *
 *   ph:chaos:crash:<worker>  = N  -> the worker that processes the N-th job
 *                                    from now exits immediately (like kill -9:
 *                                    in-flight messages are not acked)
 * Docker restarts the process (restart: unless-stopped).
 */
export async function chaosTick(redis: Redis, worker: string): Promise<void> {
  const key = `ph:chaos:crash:${worker}`;
  const armed = await redis.get(key).catch(() => null);
  if (!armed) return;
  const left = await redis.decr(key).catch(() => null);
  if (left === null) return;
  if (left === 0) {
    await redis.del(key);
    logger.fatal({ worker }, 'CHAOS: crashing worker now');
    process.exit(137);
  }
  if (left < 0) await redis.del(key);
}
