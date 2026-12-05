import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot, mountCommonAdmin } from '../../packages/core/boot';
import { env, envInt } from '../../packages/core/config';
import { EVENTS, PRIORITY, QUEUES, type ApplicantRegisteredV1, type FeePaidV1, type PhotoUpdatedV1 } from '../../packages/core/events';
import { ah, createApp, HttpError, listen } from '../../packages/core/http';
import { applyOnce } from '../../packages/core/inbox';
import { logger } from '../../packages/core/logger';
import { enqueueEvent, enqueueMany } from '../../packages/core/outbox';
import { consume } from '../../packages/core/rabbit';
import { ObjectStore } from '../../packages/core/s3';
import { generateCentres } from './algorithm';
import { isReleased, recomputeFull, toCentreIn } from './runs';
import { admitCards, allocationRuns, candidates, centres, seatAssignments, settings, unallocated } from './schema';

const SERVICE = 'allocation';
const CONSUMER = 'allocation.candidates';

async function main() {
  const ctx = await boot(SERVICE);
  const { db, clock, pool } = ctx;
  const store = new ObjectStore();

  // ---- keep a local copy of applicants (no reads of application's DB) ----
  await consume(
    ctx.rabbit,
    { queue: CONSUMER, bindings: [EVENTS.APPLICANT_REGISTERED, EVENTS.FEE_PAID, EVENTS.PHOTO_UPDATED], prefetch: 50 },
    async (ev) => {
      await applyOnce(db, CONSUMER, ev, async (tx) => {
        const now = await clock.now();
        if (ev.type === EVENTS.APPLICANT_REGISTERED) {
          const d = ev.data as ApplicantRegisteredV1;
          const eligible = d.feeStatus !== 'UNPAID';
          await tx
            .insert(candidates)
            .values({
              applicantId: d.applicantId,
              name: d.name,
              phone: d.phone,
              districtPrefs: d.districtPrefs,
              needsGroundFloor: d.needsGroundFloor,
              needsScribe: d.needsScribe,
              appliedAt: new Date(d.appliedAt),
              eligible,
              // seeded applicants are eligible from the moment they applied
              eligibleSince: eligible ? new Date(d.appliedAt) : null,
              photoVersion: d.photoVersion,
            })
            .onConflictDoNothing();
        } else if (ev.type === EVENTS.FEE_PAID) {
          const d = ev.data as FeePaidV1;
          // fee.paid can arrive before applicant.registered: then retry later
          const res = await tx
            .update(candidates)
            .set({ eligible: true, eligibleSince: now })
            .where(and(eq(candidates.applicantId, d.applicantId), eq(candidates.eligible, false)))
            .returning({ id: candidates.applicantId });
          if (!res.length) {
            const [c] = await tx.select({ id: candidates.applicantId }).from(candidates).where(eq(candidates.applicantId, d.applicantId));
            if (!c) throw new Error('fee.paid before applicant.registered; retry');
          }
        } else if (ev.type === EVENTS.PHOTO_UPDATED) {
          const d = ev.data as PhotoUpdatedV1;
          const res = await tx
            .update(candidates)
            .set({ photoVersion: sql`GREATEST(${candidates.photoVersion}, ${d.photoVersion})` })
            .where(eq(candidates.applicantId, d.applicantId))
            .returning({ id: candidates.applicantId });
          if (!res.length) throw new Error('photo update before applicant.registered; retry');
          // Only this candidate's card is regenerated, ahead of any bulk run.
          if (await isReleased(tx)) {
            await enqueueEvent(tx, {
              type: EVENTS.JOB_ADMIT_CARD,
              key: d.applicantId,
              data: { applicantId: d.applicantId, reason: 'PHOTO_CHANGED' },
              queue: QUEUES.ADMIT_CARDS,
              priority: PRIORITY.URGENT,
            });
          }
        }
      });
    },
  );

  const app = createApp();
  const admin = mountCommonAdmin(app, ctx, SERVICE);

  // Deterministic centres for demos and tests.
  app.post(
    '/admin/centres/seed',
    admin,
    ah(async (req, res) => {
      const p = z
        .object({ districts: z.number().int().min(1).max(30).default(30), perDistrict: z.number().int().min(1).max(30).default(15), seatScale: z.number().positive().default(1), seed: z.number().int().default(1) })
        .parse(req.body);
      const list = generateCentres(p.districts, p.perDistrict, p.seatScale, p.seed);
      await db
        .insert(centres)
        .values(list.map((c) => ({ ...c, name: `Govt. Exam Centre ${c.id} (D${c.district})`, address: `Block ${c.id}, District ${c.district}`, status: 'ACTIVE' })))
        .onConflictDoNothing();
      const totals = list.reduce((s, c) => s + c.seats * 3, 0);
      res.json({ centres: list.length, seatsAllShifts: totals });
    }),
  );

  app.get('/admin/centres', admin, ah(async (_req, res) => res.json(await db.select().from(centres).orderBy(asc(centres.id)))));

  // Request a run. FULL runs record their inputs (eligible cut-off and a
  // snapshot of the centres), so they can be recomputed and compared.
  app.post(
    '/admin/allocation/runs',
    admin,
    ah(async (req, res) => {
      const kind = z.enum(['FULL', 'INCREMENTAL']).parse(req.body.kind ?? 'FULL');
      const now = await clock.now();
      const run = await db.transaction(async (tx) => {
        if (kind === 'FULL') {
          const [done] = await tx.select().from(allocationRuns).where(eq(allocationRuns.kind, 'FULL'));
          if (done) return done; // idempotent: there is one initial allocation
        }
        const snapshot = (await tx.select().from(centres).orderBy(asc(centres.id))).map(toCentreIn);
        const r = {
          id: randomUUID(),
          kind,
          status: 'QUEUED',
          cutoff: now,
          centresSnapshot: kind === 'FULL' ? snapshot : null,
          requestedAt: now,
        };
        await tx.insert(allocationRuns).values(r);
        await enqueueEvent(tx, { type: EVENTS.JOB_ALLOCATION, key: r.id, data: { runId: r.id }, queue: QUEUES.ALLOCATION, priority: PRIORITY.BULK });
        return r;
      });
      res.status(202).json(run);
    }),
  );

  app.get('/admin/allocation/runs', admin, ah(async (_req, res) => res.json(await db.select({ id: allocationRuns.id, kind: allocationRuns.kind, status: allocationRuns.status, centreId: allocationRuns.centreId, inputHash: allocationRuns.inputHash, outputHash: allocationRuns.outputHash, allocated: allocationRuns.allocated, unallocated: allocationRuns.unallocated, requestedAt: allocationRuns.requestedAt, completedAt: allocationRuns.completedAt }).from(allocationRuns).orderBy(asc(allocationRuns.requestedAt)))));

  // "Running it again on the same data gives exactly the same result."
  app.post(
    '/admin/allocation/verify',
    admin,
    ah(async (_req, res) => {
      const [run] = await db.select().from(allocationRuns).where(and(eq(allocationRuns.kind, 'FULL'), eq(allocationRuns.status, 'DONE')));
      if (!run) throw new HttpError(409, 'no completed FULL run');
      const t0 = Date.now();
      const again = await recomputeFull(db, run);
      res.json({
        runId: run.id,
        storedInputHash: run.inputHash,
        recomputedInputHash: again.inputHash,
        storedOutputHash: run.outputHash,
        recomputedOutputHash: again.outputHash,
        identical: again.inputHash === run.inputHash && again.outputHash === run.outputHash,
        recomputeMs: Date.now() - t0,
      });
    }),
  );

  // Invariant 2 / 3 / accessibility checks, straight from the data.
  app.get(
    '/admin/allocation/check',
    admin,
    ah(async (_req, res) => {
      const q = async (s: string) => (await pool.query(s)).rows;
      const overfilled = await q(`SELECT a.centre_id, a.shift, count(*)::int AS n, c.seats FROM seat_assignments a JOIN centres c ON c.id = a.centre_id
                                   WHERE a.status='ACTIVE' GROUP BY a.centre_id, a.shift, c.seats HAVING count(*) > c.seats`);
      const multiSeat = await q(`SELECT applicant_id FROM seat_assignments WHERE status='ACTIVE' GROUP BY applicant_id HAVING count(*) > 1`);
      const accessViolations = await q(`SELECT a.applicant_id FROM seat_assignments a JOIN candidates c ON c.applicant_id = a.applicant_id
                                        WHERE a.status='ACTIVE' AND c.needs_ground_floor AND a.seat_no > a.ground_floor_capacity`);
      const inCancelled = await q(`SELECT count(*)::int AS n FROM seat_assignments a JOIN centres c ON c.id=a.centre_id WHERE a.status='ACTIVE' AND c.status='CANCELLED'`);
      const [counts] = await q(`SELECT (SELECT count(*) FROM candidates WHERE eligible)::int AS eligible,
                                       (SELECT count(*) FROM seat_assignments WHERE status='ACTIVE')::int AS seated,
                                       (SELECT count(*) FROM unallocated)::int AS unallocated,
                                       (SELECT count(*) FROM candidates WHERE eligible AND needs_ground_floor)::int AS needs_ground`);
      res.json({ overfilled, multiSeat: multiSeat.length, accessViolations: accessViolations.length, seatedInCancelledCentre: inCancelled[0].n, ...counts });
    }),
  );

  // Centre cancels: mark it, then move only its candidates.
  app.post(
    '/admin/centres/:id/cancel',
    admin,
    ah(async (req, res) => {
      const id = Number(req.params.id);
      const now = await clock.now();
      const run = await db.transaction(async (tx) => {
        const [c] = await tx.select().from(centres).where(eq(centres.id, id)).for('update');
        if (!c) throw new HttpError(404, 'centre not found');
        if (c.status === 'CANCELLED') {
          const [r] = await tx.select().from(allocationRuns).where(and(eq(allocationRuns.kind, 'CANCELLATION'), eq(allocationRuns.centreId, id)));
          return r;
        }
        await tx.update(centres).set({ status: 'CANCELLED', cancelledAt: now }).where(eq(centres.id, id));
        const r = { id: randomUUID(), kind: 'CANCELLATION', centreId: id, status: 'QUEUED', cutoff: now, requestedAt: now };
        await tx.insert(allocationRuns).values(r);
        // urgent: must not wait behind a bulk job
        await enqueueEvent(tx, { type: EVENTS.JOB_ALLOCATION, key: r.id, data: { runId: r.id }, queue: QUEUES.ALLOCATION, priority: PRIORITY.URGENT });
        return r;
      });
      res.status(202).json(run);
    }),
  );

  app.get(
    '/admin/candidates/:id/seat',
    admin,
    ah(async (req, res) => {
      const seats = await db.select().from(seatAssignments).where(eq(seatAssignments.applicantId, req.params.id)).orderBy(asc(seatAssignments.createdAt));
      const cards = await db.select().from(admitCards).where(eq(admitCards.applicantId, req.params.id)).orderBy(asc(admitCards.version));
      res.json({ seats, cards });
    }),
  );

  /** Snapshot of active seats per centre (for "did anyone else move?" checks). */
  app.get(
    '/admin/allocation/snapshot',
    admin,
    ah(async (_req, res) => {
      const rows = await db
        .select({ a: seatAssignments.applicantId, c: seatAssignments.centreId, s: seatAssignments.shift, n: seatAssignments.seatNo })
        .from(seatAssignments)
        .where(eq(seatAssignments.status, 'ACTIVE'));
      res.json(rows.map((r) => `${r.a}:${r.c}:${r.s}:${r.n}`));
    }),
  );

  // ---- admit cards ----
  app.post(
    '/admin/admit-cards/release',
    admin,
    ah(async (_req, res) => {
      const out = await db.transaction(async (tx) => {
        const [s] = await tx.select().from(settings).where(eq(settings.key, 'cards_released')).for('update');
        if (s?.value === true) return { alreadyReleased: true, queued: 0 };
        await tx.insert(settings).values({ key: 'cards_released', value: true }).onConflictDoUpdate({ target: settings.key, set: { value: true } });
        const ids = await tx.select({ id: seatAssignments.applicantId }).from(seatAssignments).where(eq(seatAssignments.status, 'ACTIVE')).orderBy(asc(seatAssignments.applicantId));
        await enqueueMany(
          tx,
          ids.map(({ id }) => ({ type: EVENTS.JOB_ADMIT_CARD, key: id, data: { applicantId: id, reason: 'BULK_RELEASE' }, queue: QUEUES.ADMIT_CARDS, priority: PRIORITY.BULK })),
        );
        return { alreadyReleased: false, queued: ids.length };
      });
      res.json(out);
    }),
  );

  /** Sweep: any seated candidate without a matching card gets a job (gap repair). */
  app.post(
    '/admin/admit-cards/sweep',
    admin,
    ah(async (_req, res) => {
      const { rows } = await pool.query(
        `SELECT a.applicant_id FROM seat_assignments a JOIN candidates c ON c.applicant_id=a.applicant_id
          LEFT JOIN admit_cards k ON k.applicant_id=a.applicant_id AND k.status='ISSUED'
          WHERE a.status='ACTIVE' AND (k.id IS NULL OR k.assignment_id <> a.id OR k.photo_version <> c.photo_version)`,
      );
      await db.transaction((tx) =>
        enqueueMany(
          tx,
          rows.map((r) => ({ type: EVENTS.JOB_ADMIT_CARD, key: r.applicant_id, data: { applicantId: r.applicant_id, reason: 'SWEEP' }, queue: QUEUES.ADMIT_CARDS, priority: PRIORITY.BULK })),
        ),
      );
      res.json({ queued: rows.length });
    }),
  );

  app.get(
    '/admin/admit-cards/summary',
    admin,
    ah(async (_req, res) => {
      const { rows } = await pool.query(`
        SELECT (SELECT count(*) FROM seat_assignments WHERE status='ACTIVE')::int AS seated,
               (SELECT count(*) FROM admit_cards WHERE status='ISSUED')::int AS issued,
               (SELECT count(*) FROM admit_cards WHERE status='REVOKED')::int AS revoked,
               (SELECT count(*) FROM (SELECT applicant_id FROM admit_cards WHERE status='ISSUED' GROUP BY applicant_id HAVING count(*)>1) x)::int AS duplicates,
               (SELECT count(*) FROM seat_assignments a JOIN candidates c ON c.applicant_id=a.applicant_id
                  LEFT JOIN admit_cards k ON k.applicant_id=a.applicant_id AND k.status='ISSUED'
                 WHERE a.status='ACTIVE' AND (k.id IS NULL OR k.assignment_id <> a.id OR k.photo_version <> c.photo_version))::int AS gaps`);
      res.json({ released: await isReleased(db), ...rows[0] });
    }),
  );

  app.get(
    '/admin/admit-cards/:applicantId',
    admin,
    ah(async (req, res) => {
      res.json(await db.select().from(admitCards).where(eq(admitCards.applicantId, req.params.applicantId)).orderBy(desc(admitCards.version)));
    }),
  );

  // PDF bytes (the public API streams this to the candidate after auth).
  app.get(
    '/internal/admit-cards/:cardId/pdf',
    admin,
    ah(async (req, res) => {
      const [c] = await db.select().from(admitCards).where(eq(admitCards.id, req.params.cardId));
      if (!c) throw new HttpError(404, 'card not found');
      res.type('application/pdf').send(await store.get(c.objectKey));
    }),
  );

  app.get(
    '/admin/admit-cards-revoked',
    admin,
    ah(async (req, res) => {
      res.json(await db.select({ cardId: admitCards.id, applicantId: admitCards.applicantId, reason: admitCards.revokeReason }).from(admitCards).where(eq(admitCards.status, 'REVOKED')).limit(Number(req.query.limit ?? 5000)));
    }),
  );

  app.get('/admin/unallocated', admin, ah(async (_req, res) => res.json(await db.select().from(unallocated).limit(1000))));

  listen(app, envInt('PORT', 3003));
  logger.info({ verify: env('VERIFY_BASE_URL', 'http://localhost:3010') }, 'allocation api ready');
}

main().catch((err) => {
  logger.fatal({ err }, 'allocation service failed to start');
  process.exit(1);
});
