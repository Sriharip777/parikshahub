import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { boot } from '../../packages/core/boot';
import { chaosTick } from '../../packages/core/chaos';
import type { Clock } from '../../packages/core/clock';
import { env, envInt } from '../../packages/core/config';
import type { Db, Tx } from '../../packages/core/db';
import {
  EVENTS,
  type AdmitCardIssuedV1,
  type ApplicantRegisteredV1,
  type FeePaidV1,
  type FeeRefundedV1,
  type ResultBatchV1,
  type ResultScheduledV1,
} from '../../packages/core/events';
import { fetchJson } from '../../packages/core/http';
import { applyOnce } from '../../packages/core/inbox';
import { logger } from '../../packages/core/logger';
import { consume } from '../../packages/core/rabbit';
import { campaignRecipients, campaigns, contacts, notifications } from './schema';

const CONSUMER = 'notify.events';
const MAX_ATTEMPTS = 10;

/**
 * Notification worker.
 *  1. Turns events into notification rows (inbox + unique index: an event
 *     delivered twice creates one row per channel).
 *  2. Sends PENDING rows per channel within the vendor's rate (a Redis
 *     counter shared by all replicas); a 429 or timeout leaves the row
 *     PENDING: work waits instead of flooding the vendor.
 *  3. Fallback: an SMS with no delivery receipt within SMS_RECEIPT_TIMEOUT
 *     (platform clock) is UNCONFIRMED and the candidate gets a WhatsApp
 *     message instead; a WhatsApp message with no receipt for much longer
 *     falls back to SMS. Different channels, so no duplicate on a channel.
 */
async function main() {
  const ctx = await boot('notify', { relay: false });
  const { db, clock, redis } = ctx;

  await consume(
    ctx.rabbit,
    {
      queue: CONSUMER,
      bindings: [EVENTS.APPLICANT_REGISTERED, EVENTS.FEE_PAID, EVENTS.FEE_REFUNDED, EVENTS.CARD_ISSUED, EVENTS.RESULT_BATCH, EVENTS.RESULT_SCHEDULED],
      prefetch: 20,
    },
    async (ev) => {
      logger.debug({ eventId: ev.id, type: ev.type, version: ev.version }, 'event received');
      await applyOnce(db, CONSUMER, ev, async (tx) => {
        switch (ev.type) {
          case EVENTS.APPLICANT_REGISTERED: {
            const d = ev.data as ApplicantRegisteredV1;
            await tx.insert(contacts).values({ applicantId: d.applicantId, phone: d.phone }).onConflictDoNothing();
            break;
          }
          case EVENTS.FEE_PAID: {
            const d = ev.data as FeePaidV1;
            await notify(tx, d.applicantId, d.phone, `fee-receipt:${d.feeOrderId}`, 'SMS', `ParikshaHub: exam fee of Rs ${d.amountPaise / 100} received. Ref ${d.feeOrderId.slice(0, 8)}`);
            break;
          }
          case EVENTS.FEE_REFUNDED: {
            const d = ev.data as FeeRefundedV1;
            await notify(tx, d.applicantId, d.phone, `fee-refund:${d.feeOrderId}`, 'SMS', `ParikshaHub: Rs ${d.amountPaise / 100} refunded (${d.reason}).`);
            break;
          }
          case EVENTS.CARD_ISSUED: {
            const d = ev.data as AdmitCardIssuedV1;
            if (d.version < 2) break; // first cards are announced by the release, not one by one
            const [c] = await tx.select().from(contacts).where(eq(contacts.applicantId, d.applicantId));
            if (!c) throw new Error('contact not known yet; retry');
            await notify(tx, d.applicantId, c.phone, `card-reissue:${d.cardId}`, 'SMS', `ParikshaHub: your admit card was reissued (v${d.version}): roll ${d.rollNo}, ${d.centreName}, shift ${d.shift}. Your old card is no longer valid.`);
            break;
          }
          case EVENTS.RESULT_BATCH: {
            const d = ev.data as ResultBatchV1;
            const who = d.revision === 1 ? d.entries : d.entries.filter((e) => e.changed);
            if (who.length) await tx.insert(campaignRecipients).values(who.map((e) => ({ revision: d.revision, applicantId: e.applicantId }))).onConflictDoNothing();
            const [camp] = await tx.select().from(campaigns).where(eq(campaigns.revision, d.revision));
            if (camp) await materialise(tx, camp, who.map((e) => e.applicantId));
            break;
          }
          case EVENTS.RESULT_SCHEDULED: {
            const d = ev.data as ResultScheduledV1;
            // Result day: SMS alone (100/s) cannot reach 9 lakh in 30 minutes.
            // Give SMS the share it can carry in the window; the rest go by WhatsApp first.
            const smsShare = d.revision === 1 ? Math.min(1000, Math.floor((envInt('SMS_RATE', 100) * envInt('NOTIFY_WINDOW_SEC', 1800) * 1000) / Math.max(1, d.total))) : 1000;
            const camp = { revision: d.revision, publishAt: new Date(d.publishAt), total: d.total, smsShare };
            await tx.insert(campaigns).values(camp).onConflictDoNothing();
            const ids = (await tx.select({ a: campaignRecipients.applicantId }).from(campaignRecipients).where(eq(campaignRecipients.revision, d.revision))).map((r) => r.a);
            await materialise(tx, camp, ids);
            break;
          }
        }
      });
    },
  );

  startSender(ctx.pool, db, redis, clock, 'SMS', env('SMS_URL'), envInt('SMS_RATE', 100));
  startSender(ctx.pool, db, redis, clock, 'WHATSAPP', env('WHATSAPP_URL'), envInt('WHATSAPP_RATE', 300));
  startFallbackSweeper(db, clock);
}

async function notify(tx: Tx, candidateId: string, phone: string, key: string, channel: string, body: string, notBefore: Date | null = null) {
  await tx
    .insert(notifications)
    .values({ id: randomUUID(), candidateId, notificationKey: key, channel, recipient: phone, body, status: 'PENDING', notBefore })
    .onConflictDoNothing();
}

async function materialise(tx: Tx, camp: typeof campaigns.$inferSelect, applicantIds: string[]) {
  if (!applicantIds.length) return;
  const people = await tx.select().from(contacts).where(inArray(contacts.applicantId, applicantIds));
  if (people.length < applicantIds.length) throw new Error('contacts not all known yet; retry');
  const key = `result:rev${camp.revision}`;
  const text =
    camp.revision === 1
      ? 'ParikshaHub: the written exam result is published. Log in to see your marks and rank.'
      : `ParikshaHub: the result was revised (revision ${camp.revision}). Log in to see what changed and why.`;
  const rows = people.map((p) => {
    const bucket = createHash('sha256').update(p.applicantId).digest().readUInt16BE(0) % 1000;
    return {
      id: randomUUID(),
      candidateId: p.applicantId,
      notificationKey: key,
      channel: bucket < camp.smsShare ? 'SMS' : 'WHATSAPP',
      recipient: p.phone,
      body: text,
      status: 'PENDING',
      notBefore: camp.publishAt, // nobody hears about a result before its minute
    };
  });
  for (let i = 0; i < rows.length; i += 2000) await tx.insert(notifications).values(rows.slice(i, i + 2000)).onConflictDoNothing();
}

/** Shared per-second budget for a vendor across every worker replica. */
async function acquire(redis: Redis, channel: string, rate: number): Promise<void> {
  for (;;) {
    const sec = Math.floor(Date.now() / 1000);
    const key = `ph:rate:${channel}:${sec}`;
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 3);
    if (n <= rate) return;
    await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + 5));
  }
}

function startSender(pool: import('pg').Pool, _db: Db, redis: Redis, clock: Clock, channel: string, url: string, rate: number) {
  const tick = async () => {
    let sent = 0;
    const client = await pool.connect().catch(() => null);
    if (client) {
      try {
        const now = await clock.now();
        await client.query('BEGIN');
        const { rows } = await client.query(
          `SELECT id, recipient, body, attempts FROM notifications
            WHERE channel = $1 AND status = 'PENDING' AND (not_before IS NULL OR not_before <= $2)
            ORDER BY created_at LIMIT $3 FOR UPDATE SKIP LOCKED`,
          [channel, now, Math.max(20, rate)],
        );
        const conc = 20;
        let i = 0;
        await Promise.all(
          Array.from({ length: conc }, async () => {
            while (i < rows.length) {
              const n = rows[i++];
              await chaosTick(redis, 'notify-worker');
              await acquire(redis, channel, rate);
              try {
                const res = await fetchJson<{ messageId: string }>(`${url}/messages`, { body: { to: n.recipient, text: n.body, clientRef: n.id }, timeoutMs: 5000 });
                if (res.status === 429) throw new Error('vendor rate limited');
                if (res.status >= 300) throw new Error(`vendor returned ${res.status}`);
                await client.query(`UPDATE notifications SET status='SENT', sent_at=$3, vendor_message_id=$2, attempts=attempts+1 WHERE id=$1 AND status='PENDING'`, [n.id, res.body.messageId, now]);
                sent++;
              } catch (err) {
                const failed = n.attempts + 1 >= MAX_ATTEMPTS;
                if (failed) logger.error({ id: n.id, channel, err: String(err) }, 'ALERT notification failed permanently');
                await client.query(`UPDATE notifications SET attempts=attempts+1, last_error=$2, status=$3 WHERE id=$1`, [n.id, String(err), failed ? 'FAILED' : 'PENDING']);
              }
            }
          }),
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        logger.error({ err: String(err), channel }, 'sender tick failed');
      } finally {
        client.release();
      }
    }
    setTimeout(tick, sent ? 0 : 300);
  };
  void tick();
}

/** Find who was not reached and reach them on the other channel, once. */
function startFallbackSweeper(db: Db, clock: Clock) {
  const smsTimeout = envInt('SMS_RECEIPT_TIMEOUT_MS', 10 * 60_000);
  const waTimeout = envInt('WHATSAPP_RECEIPT_TIMEOUT_MS', 2 * 3600_000);
  const sweep = async () => {
    try {
      const now = await clock.now();
      for (const [from, to, timeout] of [
        ['SMS', 'WHATSAPP', smsTimeout],
        ['WHATSAPP', 'SMS', waTimeout],
      ] as const) {
        const stale = await db
          .select()
          .from(notifications)
          .where(and(eq(notifications.channel, from), eq(notifications.status, 'SENT'), isNotNull(notifications.sentAt), lt(notifications.sentAt, new Date(now.getTime() - timeout))))
          .limit(2000);
        if (!stale.length) continue;
        await db.transaction(async (tx) => {
          for (const n of stale) {
            const upd = await tx.update(notifications).set({ status: 'UNCONFIRMED' }).where(and(eq(notifications.id, n.id), eq(notifications.status, 'SENT'))).returning({ id: notifications.id });
            if (!upd.length) continue;
            await tx
              .insert(notifications)
              .values({ id: randomUUID(), candidateId: n.candidateId, notificationKey: n.notificationKey, channel: to, recipient: n.recipient, body: n.body, status: 'PENDING', isFallback: true })
              .onConflictDoNothing();
          }
        });
        logger.info({ from, to, count: stale.length }, 'no delivery receipt; falling back to the other channel');
      }
    } catch (err) {
      logger.error({ err: String(err) }, 'fallback sweep failed');
    }
    setTimeout(sweep, 2000);
  };
  void sweep();
  void sql;
}

main().catch((err) => {
  logger.fatal({ err }, 'notify worker failed to start');
  process.exit(1);
});
