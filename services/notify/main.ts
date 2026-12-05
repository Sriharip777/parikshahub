import { and, asc, eq, inArray } from 'drizzle-orm';
import { boot, mountCommonAdmin } from '../../packages/core/boot';
import { env, envInt } from '../../packages/core/config';
import { ah, createApp, hmacVerify, listen } from '../../packages/core/http';
import { logger } from '../../packages/core/logger';
import { notifications } from './schema';

/** Notification service API: vendor receipts, helpdesk and invariant checks. */
async function main() {
  const ctx = await boot('notify', { relay: false });
  const { db, pool } = ctx;
  const vendorSecret = env('VENDOR_SECRET', 'dev-vendor-secret');
  const app = createApp();
  const admin = mountCommonAdmin(app, ctx, 'notify');

  // Delivery receipts. Late, duplicated or out-of-order receipts are harmless:
  // they only ever move a row to DELIVERED.
  const receipt = ah(async (req, res) => {
    const raw = (req as typeof req & { rawBody?: string }).rawBody ?? '';
    if (!hmacVerify(vendorSecret, raw, req.header('x-signature'))) return void res.status(401).json({ error: 'bad signature' });
    const { clientRef, status } = req.body ?? {};
    if (status === 'DELIVERED' && typeof clientRef === 'string' && /^[0-9a-f-]{36}$/.test(clientRef)) {
      await db
        .update(notifications)
        .set({ status: 'DELIVERED', deliveredAt: new Date() })
        .where(and(eq(notifications.id, clientRef), inArray(notifications.status, ['SENT', 'UNCONFIRMED', 'PENDING'])));
    }
    res.json({ ok: true });
  });
  app.post('/webhooks/sms-receipt', receipt);
  app.post('/webhooks/whatsapp-receipt', receipt);

  app.get(
    '/admin/notifications',
    admin,
    ah(async (req, res) => {
      const candidateId = String(req.query.candidateId ?? '');
      res.json(await db.select().from(notifications).where(eq(notifications.candidateId, candidateId)).orderBy(asc(notifications.createdAt)));
    }),
  );

  /** Reach report for a notification key (e.g. result:rev1). */
  app.get(
    '/admin/reach/:key',
    admin,
    ah(async (req, res) => {
      const key = req.params.key;
      const q = async (s: string) => (await pool.query(s, [key])).rows;
      const byChannel = await q(`SELECT channel, status, count(*)::int n FROM notifications WHERE notification_key=$1 GROUP BY 1,2 ORDER BY 1,2`);
      const [people] = await q(`SELECT count(DISTINCT candidate_id)::int AS recipients,
                                       count(DISTINCT candidate_id) FILTER (WHERE status='DELIVERED')::int AS reached
                                  FROM notifications WHERE notification_key=$1`);
      const [dups] = await q(`SELECT count(*)::int n FROM (SELECT candidate_id, channel FROM notifications WHERE notification_key=$1 GROUP BY 1,2 HAVING count(*)>1) x`);
      const [pending] = await q(`SELECT count(*)::int n FROM notifications WHERE notification_key=$1 AND status IN ('WAITING','PENDING','SENT')`);
      res.json({ key, ...people, unreached: people.recipients - people.reached, inFlight: pending.n, duplicatesOnSameChannel: dups.n, byChannel });
    }),
  );

  /** Announcement to every known candidate (e.g. exam-day notice), SMS first. */
  app.post(
    '/admin/broadcast',
    admin,
    ah(async (req, res) => {
      const key = String(req.body.key ?? '');
      const text = String(req.body.text ?? '');
      if (!/^broadcast:[\w-]{1,60}$/.test(key) || !text) return void res.status(400).json({ error: 'key "broadcast:<name>" and text required' });
      const { rowCount } = await pool.query(
        `INSERT INTO notifications (id, candidate_id, notification_key, channel, recipient, body, status)
         SELECT gen_random_uuid(), applicant_id, $1, 'SMS', phone, $2, 'PENDING' FROM contacts
         ON CONFLICT DO NOTHING`,
        [key, text],
      );
      res.status(202).json({ key, queued: rowCount });
    }),
  );

  listen(app, envInt('PORT', 3002));
  logger.info('notify api ready');
}

main().catch((err) => {
  logger.fatal({ err }, 'notify api failed to start');
  process.exit(1);
});
