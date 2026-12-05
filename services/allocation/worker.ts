import { boot } from '../../packages/core/boot';
import { chaosTick } from '../../packages/core/chaos';
import { envInt } from '../../packages/core/config';
import { EVENTS, QUEUES } from '../../packages/core/events';
import { logger } from '../../packages/core/logger';
import { consume } from '../../packages/core/rabbit';
import { executeRun } from './runs';

/**
 * Allocation worker: one run at a time (prefetch 1 + advisory lock).
 * A run is one transaction, so a killed worker leaves nothing half-done.
 */
async function main() {
  const ctx = await boot('allocation', { relay: false, poolSize: 4 });
  const seatEventVersion = envInt('SEAT_EVENT_VERSION', 2);
  await consume(ctx.rabbit, { queue: QUEUES.ALLOCATION, prefetch: 1 }, async (ev) => {
    if (ev.type !== EVENTS.JOB_ALLOCATION) return;
    await chaosTick(ctx.redis, 'allocation-worker');
    const { runId } = ev.data as { runId: string };
    await executeRun(ctx.db, runId, await ctx.clock.now(), seatEventVersion);
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'allocation worker failed to start');
  process.exit(1);
});
