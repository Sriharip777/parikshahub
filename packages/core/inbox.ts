import { inbox } from './schema';
import type { Db, Tx } from './db';
import type { EventEnvelope } from './events';
import { logger } from './logger';

/**
 * Apply an event exactly once per consumer. The inbox row and the
 * handler's writes commit together: either both happen or neither does.
 * Returns false if the event was already applied.
 */
export async function applyOnce(
  db: Db,
  consumer: string,
  env: EventEnvelope,
  fn: (tx: Tx) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(inbox)
      .values({ consumer, eventId: env.id, eventType: env.type })
      .onConflictDoNothing()
      .returning({ id: inbox.eventId });
    if (inserted.length === 0) {
      logger.info({ eventId: env.id, type: env.type }, 'duplicate event skipped');
      return false;
    }
    await fn(tx);
    return true;
  });
}
