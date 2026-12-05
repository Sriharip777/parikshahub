import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Request } from 'express';
import { z } from 'zod';
import { signToken, verifyToken } from '../../packages/core/auth';
import { boot, mountCommonAdmin } from '../../packages/core/boot';
import { env, envInt } from '../../packages/core/config';
import { EVENTS, type AnswerKeyPublishedV1, type ApplicantRegisteredV1, type PhotoUpdatedV1 } from '../../packages/core/events';
import { ah, createApp, hmacVerify, HttpError, listen } from '../../packages/core/http';
import { applyOnce } from '../../packages/core/inbox';
import { logger } from '../../packages/core/logger';
import { enqueueEvent, enqueueMany } from '../../packages/core/outbox';
import { consume } from '../../packages/core/rabbit';
import { ObjectStore } from '../../packages/core/s3';
import { withTrace } from '../../packages/core/trace';
import { Payments } from './payments';
import { applicants, feeOrders, gatewayCallbacks, keyStages, objections, outbox } from './schema';

const SERVICE = 'application';
const CONSUMER = 'application.keys';

async function main() {
  const ctx = await boot(SERVICE);
  const { db, clock } = ctx;
  const store = new ObjectStore();
  const authSecret = env('AUTH_SECRET');
  const gatewaySecret = env('GATEWAY_SECRET');
  const payments = new Payments(db, clock, {
    gatewayUrl: env('GATEWAY_URL'),
    callbackUrl: `${env('PUBLIC_URL')}/webhooks/gateway`,
    createTimeoutMs: envInt('GATEWAY_CREATE_TIMEOUT_MS', 2000),
    unknownOrderGraceMs: envInt('UNKNOWN_ORDER_GRACE_MS', 60_000),
  });

  // Reconciler: every replica runs it; row locks make concurrent runs safe.
  const reconcileLoop = async () => {
    await payments.reconcileOnce().catch((err) => logger.error({ err: String(err) }, 'reconcile loop failed'));
    setTimeout(reconcileLoop, envInt('RECONCILE_INTERVAL_MS', 1000));
  };
  void reconcileLoop();

  // Answer keys decide objections: upheld when the final key differs from
  // the provisional key on that question (changed, extra answer, dropped).
  await consume(ctx.rabbit, { queue: CONSUMER, bindings: [EVENTS.KEY_PUBLISHED] }, async (ev) => {
    const k = ev.data as AnswerKeyPublishedV1;
    await applyOnce(db, CONSUMER, ev, async (tx) => {
      const [cur] = await tx.select().from(keyStages).where(eq(keyStages.shift, k.shift)).for('update');
      if (cur && cur.version >= k.version) return; // older or same key arriving late
      if (k.stage === 'PROVISIONAL') {
        await tx
          .insert(keyStages)
          .values({ shift: k.shift, stage: 'PROVISIONAL', version: k.version, provisional: k.answers })
          .onConflictDoUpdate({ target: keyStages.shift, set: { stage: 'PROVISIONAL', version: k.version, provisional: k.answers } });
        return;
      }
      const provisional = cur?.provisional ?? [];
      await tx
        .insert(keyStages)
        .values({ shift: k.shift, stage: 'FINAL', version: k.version, provisional })
        .onConflictDoUpdate({ target: keyStages.shift, set: { stage: 'FINAL', version: k.version } });
      const now = await clock.now();
      const filed = await tx
        .select()
        .from(objections)
        .where(and(eq(objections.shift, k.shift), eq(objections.status, 'FILED')));
      let upheld = 0;
      for (const ob of filed) {
        const before = JSON.stringify([...(provisional[ob.questionNo - 1] ?? [])].sort());
        const after = JSON.stringify([...(k.answers[ob.questionNo - 1] ?? [])].sort());
        const isUpheld = before !== after;
        await tx
          .update(objections)
          .set({ status: isUpheld ? 'UPHELD' : 'REJECTED', decidedKeyVersion: k.version })
          .where(eq(objections.id, ob.id));
        if (isUpheld && (await payments.scheduleObjectionRefund(tx, ob.id, now))) upheld++;
      }
      await tx
        .update(objections)
        .set({ status: 'CLOSED_UNPAID', decidedKeyVersion: k.version })
        .where(and(eq(objections.shift, k.shift), eq(objections.status, 'AWAITING_PAYMENT')));
      logger.info({ shift: k.shift, version: k.version, decided: filed.length, upheld }, 'objections decided by final key');
    });
  });

  const app = createApp();
  const admin = mountCommonAdmin(app, ctx, SERVICE);

  /** The applicant themself (candidate token) or an operator. */
  const selfOrAdmin = (req: Request, id: string) => {
    if (req.header('x-admin-token') === env('ADMIN_TOKEN')) return;
    const claims = verifyToken(authSecret, (req.header('authorization') ?? '').replace(/^Bearer /, ''));
    if (claims?.role === 'board') return;
    if (claims?.role === 'candidate' && claims.sub === id) return;
    throw new HttpError(claims ? 403 : 401, claims ? 'not your application' : 'login required');
  };

  const applySchema = z.object({
    name: z.string().min(1),
    phone: z.string().min(6),
    dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    districtPrefs: z.array(z.number().int().min(1).max(30)).length(3).default([1, 2, 3]),
    needsGroundFloor: z.boolean().default(false),
    needsScribe: z.boolean().default(false),
    feeWaived: z.boolean().default(false),
  });

  const registeredEvent = (a: typeof applicants.$inferSelect): ApplicantRegisteredV1 => ({
    applicantId: a.id,
    name: a.name,
    phone: a.phone,
    dateOfBirth: a.dateOfBirth,
    districtPrefs: a.districtPrefs,
    needsGroundFloor: a.needsGroundFloor,
    needsScribe: a.needsScribe,
    appliedAt: a.appliedAt.toISOString(),
    feeStatus: a.feeStatus as ApplicantRegisteredV1['feeStatus'],
    photoVersion: a.photoVersion,
  });

  app.post(
    '/applicants',
    ah(async (req, res) => {
      const input = applySchema.parse(req.body);
      if (new Set(input.districtPrefs).size !== 3) throw new HttpError(400, 'three different districts required');
      const row = {
        id: randomUUID(),
        ...input,
        // decision: a scribe always sits on the ground floor
        needsGroundFloor: input.needsGroundFloor || input.needsScribe,
        feeStatus: input.feeWaived ? 'WAIVED' : 'UNPAID',
        photoVersion: 1,
        appliedAt: await clock.now(),
      };
      await db.transaction(async (tx) => {
        await tx.insert(applicants).values(row);
        await enqueueEvent(tx, { type: EVENTS.APPLICANT_REGISTERED, key: row.id, data: registeredEvent(row) });
      });
      res.status(201).json({ ...row, token: signToken(authSecret, { sub: row.id, role: 'candidate' }) });
    }),
  );

  app.get(
    '/applicants/:id',
    ah(async (req, res) => {
      selfOrAdmin(req, req.params.id);
      const [a] = await db.select().from(applicants).where(eq(applicants.id, req.params.id));
      if (!a) throw new HttpError(404, 'applicant not found');
      res.json(a);
    }),
  );

  app.post(
    '/applicants/:id/fee/pay',
    ah(async (req, res) => {
      selfOrAdmin(req, req.params.id);
      const out = await payments.startExamFee(req.params.id);
      res.status(out.httpStatus).json(out.body);
    }),
  );

  // New photo: stored by version, never overwritten. Admit card follows.
  app.put(
    '/applicants/:id/photo',
    ah(async (req, res) => {
      selfOrAdmin(req, req.params.id);
      const image = Buffer.from(String(req.body.imageBase64 ?? ''), 'base64');
      if (image.length === 0 || image.length > 500_000) throw new HttpError(400, 'imageBase64 required (max 500 KB)');
      const out = await db.transaction(async (tx) => {
        const [a] = await tx.select().from(applicants).where(eq(applicants.id, req.params.id)).for('update');
        if (!a) throw new HttpError(404, 'applicant not found');
        const photoVersion = a.photoVersion + 1;
        const photoKey = `photos/${a.id}/v${photoVersion}`;
        await store.put(photoKey, image, 'image/jpeg');
        await tx.update(applicants).set({ photoVersion }).where(eq(applicants.id, a.id));
        const data: PhotoUpdatedV1 = { applicantId: a.id, photoVersion, photoKey };
        await enqueueEvent(tx, { type: EVENTS.PHOTO_UPDATED, key: a.id, data });
        return data;
      });
      res.json(out);
    }),
  );

  // ---- objections ----
  app.post(
    '/applicants/:id/objections',
    ah(async (req, res) => {
      selfOrAdmin(req, req.params.id);
      const input = z
        .object({ shift: z.number().int().min(1).max(3), questionNo: z.number().int().min(1).max(150), claim: z.string().max(500).default('') })
        .parse(req.body);
      const [stage] = await db.select().from(keyStages).where(eq(keyStages.shift, input.shift));
      if (stage?.stage !== 'PROVISIONAL') throw new HttpError(409, 'objections are open only while the provisional key is published');
      const id = randomUUID();
      const inserted = await db
        .insert(objections)
        .values({ id, applicantId: req.params.id, ...input, status: 'AWAITING_PAYMENT', createdAt: await clock.now() })
        .onConflictDoNothing()
        .returning();
      const ob =
        inserted[0] ??
        (
          await db
            .select()
            .from(objections)
            .where(and(eq(objections.applicantId, req.params.id), eq(objections.shift, input.shift), eq(objections.questionNo, input.questionNo)))
        )[0];
      const pay = await payments.startObjectionFee(ob.id);
      res.status(pay.httpStatus).json({ objectionId: ob.id, payment: pay.body });
    }),
  );

  app.get(
    '/applicants/:id/objections',
    ah(async (req, res) => {
      selfOrAdmin(req, req.params.id);
      const obs = await db.select().from(objections).where(eq(objections.applicantId, req.params.id)).orderBy(asc(objections.createdAt));
      const orders = await db.select().from(feeOrders).where(and(eq(feeOrders.applicantId, req.params.id), eq(feeOrders.purpose, 'OBJECTION')));
      res.json(obs.map((o) => ({ ...o, orders: orders.filter((x) => x.objectionId === o.id) })));
    }),
  );

  // Gateway webhook. 200 once recorded: the outcome comes from the status
  // query, so a forged, duplicate or late callback cannot change anything.
  app.post(
    '/webhooks/gateway',
    ah(async (req, res) => {
      const raw = (req as typeof req & { rawBody?: string }).rawBody ?? '';
      const valid = hmacVerify(gatewaySecret, raw, req.header('x-signature'));
      const merchantOrderId = typeof req.body?.merchantOrderId === 'string' ? req.body.merchantOrderId : null;
      let outcome = 'rejected-signature';
      if (valid && merchantOrderId) {
        const orderTrace = await payments.traceOf(merchantOrderId);
        outcome = await withTrace(orderTrace, () => payments.syncFromGateway(merchantOrderId, 'callback'));
      }
      await db.insert(gatewayCallbacks).values({ merchantOrderId, signatureValid: valid, payload: req.body ?? {}, outcome });
      res.status(valid ? 200 : 401).json({ outcome });
    }),
  );

  // ---- admin ----
  app.get(
    '/admin/applicants/:id/fee',
    admin,
    ah(async (req, res) => {
      const id = req.params.id;
      const [a] = await db.select().from(applicants).where(eq(applicants.id, id));
      const orders = await db.select().from(feeOrders).where(eq(feeOrders.applicantId, id)).orderBy(asc(feeOrders.createdAt));
      const events = await db.select().from(outbox).where(eq(outbox.key, id)).orderBy(asc(outbox.seq));
      res.json({ applicant: a, orders, events });
    }),
  );

  app.get(
    '/admin/objections/summary',
    admin,
    ah(async (_req, res) => {
      const { rows } = await ctx.pool.query(
        `SELECT o.status, count(*)::int AS objections,
                count(*) FILTER (WHERE f.status = 'REFUNDED')::int AS refunded,
                count(*) FILTER (WHERE f.status = 'REFUND_PENDING')::int AS refund_pending
           FROM objections o LEFT JOIN fee_orders f ON f.objection_id = o.id AND f.status IN ('PAID','REFUND_PENDING','REFUNDED')
          GROUP BY o.status ORDER BY o.status`,
      );
      res.json(rows);
    }),
  );

  /**
   * What the gateway ledger should say per applicant, from our own records:
   * Rs 500 for a paid exam fee, Rs 100 per objection that was paid and not
   * refunded. Orders still in flight are listed so a checker can wait.
   */
  app.get(
    '/admin/money/expected',
    admin,
    ah(async (_req, res) => {
      const { rows } = await ctx.pool.query(
        `SELECT applicant_id,
                sum(CASE WHEN status = 'PAID' THEN amount_paise WHEN status = 'REFUND_PENDING' THEN amount_paise ELSE 0 END)::int AS expected,
                count(*) FILTER (WHERE status IN ('CREATED','PENDING','REFUND_PENDING'))::int AS in_flight,
                count(*) FILTER (WHERE purpose='EXAM_FEE' AND status='PAID')::int AS fee_paid_orders
           FROM fee_orders WHERE gateway_order_id IS NULL OR gateway_order_id NOT LIKE 'seed%'
          GROUP BY applicant_id`,
      );
      res.json(rows);
    }),
  );

  app.post(
    '/admin/reconcile',
    admin,
    ah(async (_req, res) => res.json({ checked: await payments.reconcileOnce(0) })),
  );

  /**
   * Deterministic demo data: the same seed always produces the same
   * applicants (ids are derived from seed and index), so re-running is a no-op.
   */
  app.post(
    '/admin/seed',
    admin,
    ah(async (req, res) => {
      const { count, seed, districts } = z
        .object({ count: z.number().int().min(1).max(1_000_000), seed: z.number().int().default(1), districts: z.number().int().min(3).max(30).default(30) })
        .parse(req.body);
      const base = new Date('2026-09-01T04:30:00Z').getTime();
      let created = 0;
      for (let start = 0; start < count; start += 2000) {
        const rows: ReturnType<typeof seedApplicant>[] = [];
        for (let i = start; i < Math.min(count, start + 2000); i++) rows.push(seedApplicant(seed, i, base, districts));
        await db.transaction(async (tx) => {
          const ins = await tx.insert(applicants).values(rows).onConflictDoNothing().returning();
          created += ins.length;
          await enqueueMany(tx, ins.map((a) => ({ type: EVENTS.APPLICANT_REGISTERED, key: a.id, data: registeredEvent(a) })));
        });
      }
      res.json({ requested: count, created });
    }),
  );

  app.get(
    '/admin/stats',
    admin,
    ah(async (_req, res) => {
      const [r] = await db
        .select({
          applicants: sql<number>`count(*)::int`,
          paid: sql<number>`count(*) FILTER (WHERE fee_status = 'PAID')::int`,
          waived: sql<number>`count(*) FILTER (WHERE fee_status = 'WAIVED')::int`,
        })
        .from(applicants);
      res.json(r);
    }),
  );

  listen(app, envInt('PORT', 3001));
}

function seedId(seed: number, i: number): string {
  const h = createHash('sha1').update(`ph-seed:${seed}:${i}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function seedApplicant(seed: number, i: number, base: number, districts: number) {
  const h = createHash('sha256').update(`${seed}:${i}`).digest();
  const pool = Array.from({ length: districts }, (_, k) => k + 1);
  const [d1] = pool.splice(h[0] % pool.length, 1);
  const [d2] = pool.splice(h[1] % pool.length, 1);
  const [d3] = pool.splice(h[2] % pool.length, 1);
  const scribe = h[3] < 2; // ~0.8%
  const ground = scribe || h[4] < 5; // ~2.7%
  const waived = h[5] < 40; // ~16%
  const year = 1990 + (h[6] % 15);
  return {
    id: seedId(seed, i),
    name: `Candidate ${seed}-${i}`,
    phone: `7${String(h.readUInt32BE(8) % 1_000_000_000).padStart(9, '0')}`,
    dateOfBirth: `${year}-${String((h[7] % 12) + 1).padStart(2, '0')}-${String((h[12] % 28) + 1).padStart(2, '0')}`,
    districtPrefs: [d1, d2, d3],
    needsGroundFloor: ground,
    needsScribe: scribe,
    photoVersion: 1,
    feeWaived: waived,
    feeStatus: waived ? 'WAIVED' : 'PAID', // seeded as already paid
    appliedAt: new Date(base + i * 1000),
  };
}

main().catch((err) => {
  logger.fatal({ err }, 'application service failed to start');
  process.exit(1);
});
