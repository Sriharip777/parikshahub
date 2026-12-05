import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { ConfirmChannel } from 'amqplib';
import type express from 'express';
import { outbox } from './schema';
import type { Tx } from './db';
import { latestVersion, type EventEnvelope } from './events';
import { currentTraceId } from './trace';
import { logger } from './logger';
import { publishEnvelope } from './rabbit';

export interface OutboxMessage {
  type: string;
  key: string;
  data: unknown;
  version?: number;
  /** set to send as a job to this work queue instead of the events exchange */
  queue?: string;
  priority?: number;
}

function row(e: OutboxMessage) {
  return {
    id: randomUUID(),
    type: e.type,
    version: e.version ?? latestVersion(e.type),
    key: e.key,
    payload: e.data as object,
    traceId: currentTraceId() ?? randomUUID(),
    queue: e.queue ?? null,
    priority: e.priority ?? 0,
  };
}

/** Record an event or job inside the caller's transaction. */
export async function enqueueEvent(tx: Tx, e: OutboxMessage): Promise<string> {
  const r = row(e);
  await tx.insert(outbox).values(r);
  return r.id;
}

/** Bulk variant for large fan-outs (allocation, card release, score batches). */
export async function enqueueMany(tx: Tx, msgs: OutboxMessage[], chunk = 2000): Promise<void> {
  for (let i = 0; i < msgs.length; i += chunk) {
    await tx.insert(outbox).values(msgs.slice(i, i + chunk).map(row));
  }
}

/**
 * Publishes committed outbox rows, highest priority first, then in order.
 * Several relays may run (one per replica); FOR UPDATE SKIP LOCKED gives each
 * a disjoint batch. A crash after publishing but before marking means a
 * message is published again: consumers dedupe, so at-least-once is safe.
 */
export function startOutboxRelay(pool: pg.Pool, ch: ConfirmChannel, producer: string, intervalMs = 200): () => void {
  let stopped = false;
  const tick = async () => {
    let count = 0;
    const client = await pool.connect().catch(() => null);
    if (client) {
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          `SELECT seq, id, type, version, key, payload, trace_id, queue, priority, created_at
             FROM outbox WHERE published_at IS NULL
             ORDER BY priority DESC, seq LIMIT 500 FOR UPDATE SKIP LOCKED`,
        );
        for (const r of rows) {
          const env: EventEnvelope = {
            id: r.id,
            type: r.type,
            version: r.version,
            key: r.key,
            occurredAt: new Date(r.created_at).toISOString(),
            producer,
            traceId: r.trace_id,
            data: r.payload,
          };
          await publishEnvelope(ch, env, r.queue, r.priority);
        }
        if (rows.length) {
          await ch.waitForConfirms();
          await client.query('UPDATE outbox SET published_at = now() WHERE seq = ANY($1::bigint[])', [rows.map((r) => r.seq)]);
        }
        await client.query('COMMIT');
        count = rows.length;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        logger.error({ err: String(err) }, 'outbox relay tick failed');
      } finally {
        client.release();
      }
    }
    if (!stopped) setTimeout(tick, count ? 0 : intervalMs);
  };
  void tick();
  return () => {
    stopped = true;
  };
}

/**
 * The service's event history (published events, not jobs), for rebuilding
 * read models elsewhere: GET /internal/events?after=<seq>&types=a,b&limit=n
 */
export function mountEventHistory(app: express.Express, pool: pg.Pool, producer: string, guard: express.RequestHandler): void {
  // history carries personal data (phone, date of birth): operators only
  app.get('/internal/events', guard, async (req, res, next) => {
    try {
      const after = Number(req.query.after ?? 0);
      const limit = Math.min(Number(req.query.limit ?? 1000), 5000);
      const types = req.query.types ? String(req.query.types).split(',') : null;
      const { rows } = await pool.query(
        `SELECT seq, id, type, version, key, payload, trace_id, created_at FROM outbox
          WHERE seq > $1 AND queue IS NULL AND published_at IS NOT NULL
            AND ($2::text[] IS NULL OR type = ANY($2::text[]))
          ORDER BY seq LIMIT $3`,
        [after, types, limit],
      );
      res.json(
        rows.map((r) => ({
          seq: Number(r.seq),
          envelope: {
            id: r.id,
            type: r.type,
            version: r.version,
            key: r.key,
            occurredAt: new Date(r.created_at).toISOString(),
            producer,
            traceId: r.trace_id,
            data: r.payload,
          },
        })),
      );
    } catch (err) {
      next(err);
    }
  });
}
