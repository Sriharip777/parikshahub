import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { boot, mountCommonAdmin } from '../../packages/core/boot';
import { env, envInt } from '../../packages/core/config';
import { EVENTS, PRIORITY, QUEUES, type SeatAssignedV2, type ShiftSheetsCompleteV1 } from '../../packages/core/events';
import { ah, createApp, HttpError, listen } from '../../packages/core/http';
import { applyOnce } from '../../packages/core/inbox';
import { logger } from '../../packages/core/logger';
import { sha256 } from '../../packages/core/omr';
import { enqueueEvent } from '../../packages/core/outbox';
import { consume } from '../../packages/core/rabbit';
import { ObjectStore } from '../../packages/core/s3';
import { gate } from './pipeline';
import { attendance, batches, reviewItems, rolls, sheets, shiftClosures, uploads } from './schema';

const SERVICE = 'scanning';
const CONSUMER = 'scanning.seats';

async function main() {
  const ctx = await boot(SERVICE);
  const { db, clock, pool } = ctx;
  const store = new ObjectStore();
  const hubToken = env('HUB_TOKEN', 'dev-hub-token');

  // Roll numbers come from allocation. A moved candidate's old roll goes inactive.
  await consume(ctx.rabbit, { queue: CONSUMER, bindings: [EVENTS.SEAT_ASSIGNED], prefetch: 100 }, async (ev) => {
    const d = ev.data as SeatAssignedV2;
    await applyOnce(db, CONSUMER, ev, async (tx) => {
      await tx.update(rolls).set({ active: false }).where(and(eq(rolls.applicantId, d.applicantId), eq(rolls.active, true)));
      await tx
        .insert(rolls)
        .values({ rollNo: d.rollNo, applicantId: d.applicantId, shift: d.shift, centreId: d.centreId, active: true })
        .onConflictDoUpdate({ target: rolls.rollNo, set: { applicantId: d.applicantId, shift: d.shift, centreId: d.centreId, active: true } });
    });
  });

  // Safety net: a HELD sheet whose attendance is known is gated again.
  const heldSweep = async () => {
    try {
      const { rows } = await pool.query(
        `SELECT s.id FROM sheets s JOIN attendance a ON a.roll_no = s.roll_no WHERE s.status = 'HELD' LIMIT 500`,
      );
      for (const { id } of rows) {
        await db.transaction(async (tx) => {
          const [s] = await tx.select().from(sheets).where(eq(sheets.id, id)).for('update');
          if (s?.status === 'HELD') await gate(tx, s, await clock.now());
        });
      }
      if (rows.length) logger.warn({ count: rows.length }, 'held sheets released by sweeper');
    } catch (err) {
      logger.error({ err: String(err) }, 'held sweep failed');
    }
    setTimeout(heldSweep, 5000);
  };
  void heldSweep();

  const app = createApp();
  const admin = mountCommonAdmin(app, ctx, SERVICE);
  const hub = (req: import('express').Request) => {
    if (req.header('x-hub-token') !== hubToken) throw new HttpError(401, 'hub token required');
  };

  // ---- resumable uploads ----
  app.put(
    '/hubs/:hubId/batches/:batchId',
    ah(async (req, res) => {
      hub(req);
      const expectedSheets = z.number().int().min(1).max(100_000).parse(req.body.expectedSheets);
      await db
        .insert(batches)
        .values({ hubId: req.params.hubId, batchId: req.params.batchId, expectedSheets, createdAt: await clock.now() })
        .onConflictDoNothing();
      res.json(await batchStatus(req.params.hubId, req.params.batchId));
    }),
  );

  async function batchStatus(hubId: string, batchId: string) {
    const [b] = await db.select().from(batches).where(and(eq(batches.hubId, hubId), eq(batches.batchId, batchId)));
    if (!b) throw new HttpError(404, 'batch not found');
    const got = await db.select({ n: uploads.sheetNo }).from(uploads).where(and(eq(uploads.hubId, hubId), eq(uploads.batchId, batchId))).orderBy(asc(uploads.sheetNo));
    const have = new Set(got.map((g) => g.n));
    const missing: number[] = [];
    for (let i = 1; i <= b.expectedSheets; i++) if (!have.has(i)) missing.push(i);
    return { hubId, batchId, expectedSheets: b.expectedSheets, received: have.size, missing, complete: missing.length === 0 };
  }

  app.get(
    '/hubs/:hubId/batches/:batchId',
    ah(async (req, res) => {
      hub(req);
      res.json(await batchStatus(req.params.hubId, req.params.batchId));
    }),
  );

  /**
   * One sheet image. Content-addressed: the object key and the sheet row are
   * keyed by the image's SHA-256, so the same image uploaded twice (retry,
   * duplicate batch, another hub) is stored once and read once.
   */
  app.put(
    '/hubs/:hubId/batches/:batchId/sheets/:sheetNo',
    ah(async (req, res) => {
      hub(req);
      const { hubId, batchId } = req.params;
      const sheetNo = Number(req.params.sheetNo);
      const body = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), imageBase64: z.string() }).parse(req.body);
      const bytes = Buffer.from(body.imageBase64, 'base64');
      if (sha256(bytes) !== body.sha256) throw new HttpError(422, 'checksum mismatch: upload damaged in transit, send again');
      const [b] = await db.select().from(batches).where(and(eq(batches.hubId, hubId), eq(batches.batchId, batchId)));
      if (!b) throw new HttpError(404, 'create the batch first');
      if (sheetNo < 1 || sheetNo > b.expectedSheets) throw new HttpError(400, 'sheet number outside batch');

      const imageKey = `sheets/${body.sha256}`;
      await store.put(imageKey, bytes, 'application/octet-stream'); // idempotent
      const now = await clock.now();
      const outcome = await db.transaction(async (tx) => {
        await tx.insert(uploads).values({ hubId, batchId, sheetNo, sha256: body.sha256, receivedAt: now }).onConflictDoNothing();
        const inserted = await tx
          .insert(sheets)
          .values({ id: randomUUID(), sha256: body.sha256, imageKey, status: 'RECEIVED', createdAt: now })
          .onConflictDoNothing()
          .returning({ id: sheets.id });
        if (!inserted.length) return 'duplicate-image';
        await enqueueEvent(tx, {
          type: EVENTS.JOB_SHEET_READ,
          key: inserted[0].id,
          data: { sheetId: inserted[0].id },
          queue: QUEUES.SHEET_READ,
          priority: PRIORITY.BULK,
        });
        return 'stored';
      });
      res.json({ sheetNo, outcome });
    }),
  );

  // ---- attendance (may arrive late and out of order) ----
  app.post(
    '/centres/:centreId/attendance',
    ah(async (req, res) => {
      hub(req);
      const p = z
        .object({
          shift: z.number().int().min(1).max(3),
          seq: z.number().int().min(0),
          recordedAt: z.string(),
          entries: z.array(z.object({ rollNo: z.string(), present: z.boolean() })).max(5000),
        })
        .parse(req.body);
      const now = await clock.now();
      const centreId = Number(req.params.centreId);
      const out = await db.transaction(async (tx) => {
        let applied = 0;
        let stale = 0;
        const rollsChanged: string[] = [];
        for (const e of p.entries) {
          // newer report (higher seq) wins; an older one arriving late is ignored
          const r = await tx
            .insert(attendance)
            .values({ rollNo: e.rollNo, shift: p.shift, centreId, present: e.present, seq: p.seq, recordedAt: new Date(p.recordedAt), receivedAt: now })
            .onConflictDoUpdate({
              target: attendance.rollNo,
              set: { present: e.present, seq: p.seq, recordedAt: new Date(p.recordedAt), receivedAt: now },
              setWhere: sql`${attendance.seq} < ${p.seq}`,
            })
            .returning({ rollNo: attendance.rollNo });
          if (r.length) {
            applied++;
            rollsChanged.push(e.rollNo);
          } else stale++;
        }
        // release or flag sheets that were waiting for this attendance
        let released = 0;
        let flagged = 0;
        if (rollsChanged.length) {
          // Lock these rolls' sheets in ANY status: a reader that is reading one
          // right now holds its row lock, so we wait for it and then see HELD.
          // (Filtering on status='HELD' in SQL would skip rows not yet HELD.)
          const locked = await tx.select().from(sheets).where(inArray(sheets.rollNo, rollsChanged)).for('update');
          for (const s of locked.filter((x) => x.status === 'HELD')) (await gate(tx, s, now)) === 'FORWARDED' ? released++ : flagged++;
          const already = await tx.select().from(sheets).where(and(inArray(sheets.rollNo, rollsChanged), eq(sheets.status, 'FORWARDED')));
          for (const s of already) {
            const [a] = await tx.select().from(attendance).where(eq(attendance.rollNo, s.rollNo!));
            if (a && !a.present) logger.error({ sheetId: s.id, rollNo: s.rollNo }, 'ALERT attendance corrected to absent after sheet was scored');
          }
        }
        return { applied, stale, released, flagged };
      });
      res.json(out);
    }),
  );

  // ---- review queue for people ----
  app.get(
    '/admin/review',
    admin,
    ah(async (req, res) => {
      const status = String(req.query.status ?? 'OPEN');
      res.json(await db.select().from(reviewItems).where(eq(reviewItems.status, status)).orderBy(asc(reviewItems.createdAt)).limit(Number(req.query.limit ?? 200)));
    }),
  );

  app.post(
    '/admin/review/:sheetId/resolve',
    admin,
    ah(async (req, res) => {
      const p = z
        .object({ action: z.enum(['ACCEPT', 'REJECT']), answers: z.string().regex(/^[A-D\-*]{150}$/).optional(), rollNo: z.string().optional(), note: z.string().default('') })
        .parse(req.body);
      const now = await clock.now();
      const out = await db.transaction(async (tx) => {
        const [item] = await tx.select().from(reviewItems).where(eq(reviewItems.sheetId, req.params.sheetId)).for('update');
        if (!item) throw new HttpError(404, 'no review item');
        if (item.status !== 'OPEN') return { status: item.status };
        const [s] = await tx.select().from(sheets).where(eq(sheets.id, item.sheetId)).for('update');
        if (p.action === 'REJECT' || item.reason === 'SHEET_FOR_ABSENT_CANDIDATE') {
          // decision: an absent candidate's sheet is never scored from here
          await tx.update(reviewItems).set({ status: 'DISMISSED', resolution: p.note || p.action, resolvedAt: now }).where(eq(reviewItems.sheetId, s.id));
          if (s.status !== 'FLAGGED_ABSENT') await tx.update(sheets).set({ status: 'REJECTED' }).where(eq(sheets.id, s.id));
          return { status: 'DISMISSED' };
        }
        const answers = p.answers ?? s.answers;
        const rollNo = p.rollNo ?? s.rollNo;
        if (!answers || answers.includes('?') || !rollNo) throw new HttpError(400, 'answers (no "?") and roll number needed to accept');
        const [roll] = await tx.select().from(rolls).where(eq(rolls.rollNo, rollNo));
        if (!roll?.active) throw new HttpError(400, 'roll number is not an active seat');
        await tx.update(sheets).set({ status: 'READ', answers, rollNo, shift: roll.shift, source: 'MANUAL', reason: null }).where(eq(sheets.id, s.id));
        await tx.update(reviewItems).set({ status: 'RESOLVED', resolution: p.note || 'accepted', resolvedAt: now }).where(eq(reviewItems.sheetId, s.id));
        const [fresh] = await tx.select().from(sheets).where(eq(sheets.id, s.id));
        return { status: 'RESOLVED', next: await gate(tx, fresh, now) };
      });
      res.json(out);
    }),
  );

  /**
   * A shift is complete when nothing for it is waiting on a person or on
   * attendance. Only then may scoring normalise it (normalisation needs the
   * whole shift). Forced closure is allowed but recorded.
   */
  app.post(
    '/admin/shifts/:shift/close',
    admin,
    ah(async (req, res) => {
      const shift = Number(req.params.shift);
      const force = Boolean(req.body.force);
      const now = await clock.now();
      const out = await db.transaction(async (tx) => {
        const [closed] = await tx.select().from(shiftClosures).where(eq(shiftClosures.shift, shift));
        if (closed) return { alreadyClosed: true, ...closed };
        const blockers = (
          await pool.query(
            `SELECT (SELECT count(*) FROM review_items WHERE status='OPEN' AND (shift=$1 OR shift IS NULL))::int AS open_reviews,
                    (SELECT count(*) FROM sheets WHERE status IN ('RECEIVED','READ','HELD') AND (shift=$1 OR shift IS NULL))::int AS in_progress,
                    (SELECT count(*) FROM attendance a JOIN rolls r ON r.roll_no=a.roll_no AND r.active
                       LEFT JOIN sheets s ON s.roll_no=a.roll_no AND s.status='FORWARDED'
                      WHERE a.shift=$1 AND a.present AND s.id IS NULL)::int AS present_without_sheet`,
            [shift],
          )
        ).rows[0];
        const blocked = blockers.open_reviews + blockers.in_progress + blockers.present_without_sheet > 0;
        if (blocked && !force) throw new HttpError(409, `shift ${shift} not complete: ${JSON.stringify(blockers)}`);
        const [{ n }] = (await pool.query(`SELECT count(*)::int AS n FROM sheets WHERE status='FORWARDED' AND shift=$1`, [shift])).rows;
        const [{ absent }] = (await pool.query(`SELECT count(*)::int AS absent FROM attendance WHERE shift=$1 AND NOT present`, [shift])).rows;
        const [{ flagged }] = (await pool.query(`SELECT count(*)::int AS flagged FROM sheets WHERE status='FLAGGED_ABSENT' AND shift=$1`, [shift])).rows;
        await tx.insert(shiftClosures).values({ shift, closedAt: now, sheetCount: n, forced: force && blocked, note: blocked ? JSON.stringify(blockers) : null });
        const data: ShiftSheetsCompleteV1 = { shift: shift as 1 | 2 | 3, sheetCount: n, absentCount: absent, flaggedCount: flagged };
        await enqueueEvent(tx, { type: EVENTS.SHIFT_SHEETS_COMPLETE, key: `shift-${shift}`, data });
        return { closed: true, ...data, blockers };
      });
      res.json(out);
    }),
  );

  app.get(
    '/admin/scanning/summary',
    admin,
    ah(async (_req, res) => {
      const byStatus = (await pool.query(`SELECT status, count(*)::int AS n FROM sheets GROUP BY status ORDER BY status`)).rows;
      const [u] = (
        await pool.query(`SELECT count(*)::int AS upload_parts, count(DISTINCT sha256)::int AS distinct_images,
                           (SELECT count(*) FROM sheets)::int AS sheet_rows,
                           (SELECT count(*) FROM uploads u LEFT JOIN sheets s ON s.sha256=u.sha256 WHERE s.id IS NULL)::int AS lost
                      FROM uploads`)
      ).rows;
      const openReviews = (await pool.query(`SELECT reason, count(*)::int AS n FROM review_items WHERE status='OPEN' GROUP BY reason`)).rows;
      res.json({ byStatus, uploads: u, openReviews, closures: await db.select().from(shiftClosures) });
    }),
  );

  app.get(
    '/admin/sheets/by-roll/:rollNo',
    admin,
    ah(async (req, res) => res.json(await db.select().from(sheets).where(eq(sheets.rollNo, req.params.rollNo)))),
  );

  // Sheet image bytes (public API checks the caller owns it before proxying).
  app.get(
    '/internal/sheets/:sheetId/image',
    admin,
    ah(async (req, res) => {
      const [s] = await db.select().from(sheets).where(eq(sheets.id, req.params.sheetId));
      if (!s) throw new HttpError(404, 'sheet not found');
      res.type('text/plain').send(await store.get(s.imageKey));
    }),
  );

  listen(app, envInt('PORT', 3004));
}

main().catch((err) => {
  logger.fatal({ err }, 'scanning service failed to start');
  process.exit(1);
});
