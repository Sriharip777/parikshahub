import { eq } from 'drizzle-orm';
import { boot } from '../../packages/core/boot';
import { chaosTick } from '../../packages/core/chaos';
import { envInt } from '../../packages/core/config';
import { EVENTS, QUEUES } from '../../packages/core/events';
import { logger } from '../../packages/core/logger';
import { consume } from '../../packages/core/rabbit';
import { maybeFinalise, scoreSheets } from './engine';
import { scoringRuns } from './schema';

/**
 * Scoring worker: scores a task of up to 500 sheets against the run's key
 * versions. Killing it mid-task loses nothing: the task is not acked, it is
 * redelivered, and already-written scores are skipped by the primary key.
 */
async function main() {
  const prefetch = envInt('SCORING_PREFETCH', 2);
  const ctx = await boot('scoring', { relay: false, poolSize: prefetch + 3 });
  await consume(ctx.rabbit, { queue: QUEUES.SCORING, prefetch }, async (ev) => {
    if (ev.type !== EVENTS.JOB_SCORING) return;
    await chaosTick(ctx.redis, 'scoring-worker');
    const { runId, sheetIds } = ev.data as { runId: string; sheetIds: string[] };
    const [run] = await ctx.db.select().from(scoringRuns).where(eq(scoringRuns.id, runId));
    if (!run || run.status !== 'RUNNING') return;
    const now = await ctx.clock.now();
    const added = await scoreSheets(ctx.db, sheetIds, run.keyVersions, now);
    await ctx.db.update(scoringRuns).set({ lastProgressAt: new Date() }).where(eq(scoringRuns.id, runId));
    logger.debug({ runId, sheets: sheetIds.length, added }, 'scoring task done');
    await maybeFinalise(ctx.db, ctx.pool, runId, now);
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'scoring worker failed to start');
  process.exit(1);
});
