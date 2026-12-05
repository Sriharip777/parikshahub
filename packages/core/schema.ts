import { sql } from 'drizzle-orm';
import { bigserial, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Tables every service has in its own database.
 *
 * outbox: events (and jobs) written in the same transaction as the state
 *         change they describe. A relay publishes them afterwards, so state
 *         and announced messages can never disagree, even across a crash.
 *         Rows are kept after publishing: they are the service's event
 *         history, served at GET /internal/events for read-model rebuilds.
 *         `queue` set = a job sent straight to that work queue.
 * inbox:  message ids a consumer has already applied. Duplicate deliveries
 *         are skipped inside the same transaction that applies them.
 */
export const outbox = pgTable(
  'outbox',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    id: uuid('id').notNull().unique(),
    type: text('type').notNull(),
    version: integer('version').notNull(),
    key: text('key').notNull(),
    payload: jsonb('payload').notNull(),
    traceId: text('trace_id').notNull(),
    queue: text('queue'),
    priority: integer('priority').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    index('outbox_unpublished_idx').on(t.priority, t.seq).where(sql`published_at IS NULL`),
    index('outbox_key_idx').on(t.key),
  ],
);

export const inbox = pgTable(
  'inbox',
  {
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    eventType: text('event_type').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.consumer, t.eventId] })],
);
