import { boot } from '../../packages/core/boot';
import { chaosTick } from '../../packages/core/chaos';
import { envInt } from '../../packages/core/config';
import { EVENTS, QUEUES } from '../../packages/core/events';
import { logger } from '../../packages/core/logger';
import { consume } from '../../packages/core/rabbit';
import { ObjectStore } from '../../packages/core/s3';
import { readSheet } from './pipeline';

/** Scan reader: machine-reads sheet images. Scale with --scale scan-reader=N. */
async function main() {
  const prefetch = envInt('READER_PREFETCH', 16);
  const ctx = await boot('scanning', { relay: false, poolSize: prefetch + 2 });
  const store = new ObjectStore();
  await consume(ctx.rabbit, { queue: QUEUES.SHEET_READ, prefetch }, async (ev) => {
    if (ev.type !== EVENTS.JOB_SHEET_READ) return;
    await chaosTick(ctx.redis, 'scan-reader');
    const { sheetId } = ev.data as { sheetId: string };
    const outcome = await readSheet(ctx.db, store, sheetId, await ctx.clock.now());
    if (outcome !== 'FORWARDED' && outcome !== 'HELD') logger.info({ sheetId, outcome }, 'sheet read');
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'scan reader failed to start');
  process.exit(1);
});
