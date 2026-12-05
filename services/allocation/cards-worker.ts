import { boot } from '../../packages/core/boot';
import { chaosTick } from '../../packages/core/chaos';
import { env, envInt } from '../../packages/core/config';
import { EVENTS, QUEUES } from '../../packages/core/events';
import { logger } from '../../packages/core/logger';
import { consume } from '../../packages/core/rabbit';
import { ObjectStore } from '../../packages/core/s3';
import { reconcileCard } from './cards';

/**
 * Admit card worker. Jobs come from a priority queue: urgent reissues
 * (photo change, centre cancelled) carry priority 9 and overtake the bulk
 * release (priority 1). Scale with: docker compose up --scale cards-worker=N
 */
async function main() {
  const prefetch = envInt('CARD_PREFETCH', 8);
  const ctx = await boot('allocation', { relay: false, poolSize: prefetch + 2 });
  const store = new ObjectStore();
  const verifyBase = env('VERIFY_BASE_URL', 'http://localhost:3010');
  await consume(ctx.rabbit, { queue: QUEUES.ADMIT_CARDS, prefetch }, async (ev, meta) => {
    if (ev.type !== EVENTS.JOB_ADMIT_CARD) return;
    await chaosTick(ctx.redis, 'cards-worker');
    const { applicantId, reason } = ev.data as { applicantId: string; reason: string };
    const outcome = await reconcileCard(ctx.db, store, verifyBase, applicantId, await ctx.clock.now());
    if (meta.priority > 1 || outcome !== 'issued') logger.info({ applicantId, reason, priority: meta.priority, outcome }, 'card job');
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'cards worker failed to start');
  process.exit(1);
});
