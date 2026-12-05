import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { boot, mountCommonAdmin } from '../../packages/core/boot';
import { envInt } from '../../packages/core/config';
import { EVENTS, PRIORITY, QUEUES, type AnswerKeyPublishedV1, type SheetReadyV1, type ShiftSheetsCompleteV1 } from '../../packages/core/events';
import { ah, createApp, HttpError, listen } from '../../packages/core/http';
import { applyOnce } from '../../packages/core/inbox';
import { logger } from '../../packages/core/logger';
import { enqueueEvent, enqueueMany } from '../../packages/core/outbox';
import { consume } from '../../packages/core/rabbit';
import { latestKey, maybeFinalise, missingSheetIds, scoreSheets } from './engine';
import { answerKeys, finalScores, normVersions, scores, scoringRuns, sheets, shiftStatus } from './schema';

const SERVICE = 'scoring';
const CONSUMER = 'scoring.inputs';
const TASK_SIZE = 500;

async function main() {
  const ctx = await boot(SERVICE);
  const { db, clock, pool } = ctx;

  // Sheets are scored as they arrive against the latest key for their shift,
  // so provisional marks never wait for review cases elsewhere.
  await consume(ctx.rabbit, { queue: CONSUMER, bindings: [EVENTS.SHEET_READY, EVENTS.SHIFT_SHEETS_COMPLETE], prefetch: 100 }, async (ev) => {
    const now = await clock.now();
    if (ev.type === EVENTS.SHEET_READY) {
      const d = ev.data as SheetReadyV1;
      await applyOnce(db, CONSUMER, ev, async (tx) => {
        await tx
          .insert(sheets)
          .values({ sheetId: d.sheetId, applicantId: d.applicantId, rollNo: d.rollNo, shift: d.shift, answers: d.answers, imageKey: d.imageKey, source: d.source, receivedAt: now })
          .onConflictDoNothing();
      });
      const k = await latestKey(db, d.shift);
      if (k) await scoreSheets(db, [d.sheetId], { [String(d.shift)]: k.version }, now);
    } else {
      const d = ev.data as ShiftSheetsCompleteV1;
      await applyOnce(db, CONSUMER, ev, async (tx) => {
        await tx
          .insert(shiftStatus)
          .values({ shift: d.shift, complete: true, sheetCount: d.sheetCount })
          .onConflictDoUpdate({ target: shiftStatus.shift, set: { complete: true, sheetCount: d.sheetCount } });
      });
    }
  });

  // Sweeper: finish runs whose last task completed, and re-queue work that
  // went missing (e.g. a worker died after a redelivery limit). Idempotent.
  const sweep = async () => {
    try {
      const running = await db.select().from(scoringRuns).where(eq(scoringRuns.status, 'RUNNING'));
      const now = await clock.now();
      for (const run of running) {
        if (await maybeFinalise(db, pool, run.id, now)) continue;
        if (Date.now() - run.lastProgressAt.getTime() > envInt('STALL_REQUEUE_MS', 60_000)) {
          const missing = await missingSheetIds(pool, run.keyVersions);
          await db.transaction(async (tx) => {
            await enqueueMany(tx, chunk(missing, TASK_SIZE).map((ids) => task(run.id, ids)));
            await tx.update(scoringRuns).set({ lastProgressAt: new Date() }).where(eq(scoringRuns.id, run.id));
          });
          logger.warn({ runId: run.id, requeued: missing.length }, 'scoring run stalled; re-queued missing sheets');
        }
      }
    } catch (err) {
      logger.error({ err: String(err) }, 'scoring sweep failed');
    }
    setTimeout(sweep, 2000);
  };
  void sweep();

  const app = createApp();
  const admin = mountCommonAdmin(app, ctx, SERVICE);

  // Publish a key version. Changes vs the previous version are recorded with reasons.
  app.post(
    '/admin/keys',
    admin,
    ah(async (req, res) => {
      const p = z
        .object({
          shift: z.number().int().min(1).max(3),
          stage: z.enum(['PROVISIONAL', 'FINAL']),
          answers: z.array(z.array(z.enum(['A', 'B', 'C', 'D']))).length(150),
          reasons: z.record(z.string(), z.string()).default({}),
        })
        .parse(req.body);
      const now = await clock.now();
      const out = await db.transaction(async (tx) => {
        const [prev] = await tx.select().from(answerKeys).where(eq(answerKeys.shift, p.shift)).orderBy(desc(answerKeys.version)).limit(1).for('update');
        if (prev?.stage === 'FINAL' && p.stage === 'PROVISIONAL') throw new HttpError(409, 'final key already published for this shift');
        const version = (prev?.version ?? 0) + 1;
        const changes = [];
        for (let i = 0; i < 150; i++) {
          const before = prev?.answers[i] ?? [];
          const after = p.answers[i];
          if (prev && [...before].sort().join() !== [...after].sort().join()) {
            changes.push({ q: i + 1, before, after, reason: p.reasons[String(i + 1)] ?? (after.length === 0 ? 'question dropped' : 'answer revised') });
          }
        }
        await tx.insert(answerKeys).values({ shift: p.shift, version, stage: p.stage, answers: p.answers, changes, publishedAt: now });
        const data: AnswerKeyPublishedV1 = { shift: p.shift as 1 | 2 | 3, version, stage: p.stage, answers: p.answers, changes };
        await enqueueEvent(tx, { type: EVENTS.KEY_PUBLISHED, key: `key-${p.shift}`, data });
        return { shift: p.shift, version, stage: p.stage, changes };
      });
      // provisional scoring of sheets already received
      if (out.stage === 'PROVISIONAL') {
        const ids = (await db.select({ id: sheets.sheetId }).from(sheets).where(eq(sheets.shift, p.shift))).map((r) => r.id);
        for (const c of chunk(ids, 2000)) await scoreSheets(db, c, { [String(p.shift)]: out.version }, now);
      }
      res.status(201).json(out);
    }),
  );

  app.get(
    '/admin/keys',
    admin,
    ah(async (_req, res) => {
      res.json(
        await db
          .select({ shift: answerKeys.shift, version: answerKeys.version, stage: answerKeys.stage, changes: answerKeys.changes, publishedAt: answerKeys.publishedAt })
          .from(answerKeys)
          .orderBy(asc(answerKeys.shift), asc(answerKeys.version)),
      );
    }),
  );

  /**
   * Final scoring run. Refused unless every shift is complete at scanning and
   * has a FINAL key: a result can only come from all sheets and final keys
   * (invariant 6). Work is split into tasks on the scoring queue.
   */
  app.post(
    '/admin/scoring/runs',
    admin,
    ah(async (req, res) => {
      const p = z
        .object({ reason: z.string().min(3), statsBug: z.object({ shift: z.number().int().min(1).max(3) }).nullable().default(null) })
        .parse(req.body);
      const now = await clock.now();
      const keyVersions: Record<string, number> = {};
      const problems: string[] = [];
      for (const s of [1, 2, 3]) {
        const k = await latestKey(db, s);
        if (!k || k.stage !== 'FINAL') problems.push(`shift ${s}: no final key`);
        else keyVersions[String(s)] = k.version;
        const [st] = await db.select().from(shiftStatus).where(eq(shiftStatus.shift, s));
        if (!st?.complete) problems.push(`shift ${s}: scanning not complete`);
      }
      if (problems.length) throw new HttpError(409, `cannot run final scoring: ${problems.join('; ')}`);
      const [active] = await db.select().from(scoringRuns).where(eq(scoringRuns.status, 'RUNNING'));
      if (active) throw new HttpError(409, `run ${active.id} still running`);

      const ids = (await db.select({ id: sheets.sheetId }).from(sheets).orderBy(asc(sheets.sheetId))).map((r) => r.id);
      const run = { id: randomUUID(), keyVersions, reason: p.reason, statsBug: p.statsBug, status: 'RUNNING', total: ids.length, createdAt: now, lastProgressAt: new Date() };
      await db.transaction(async (tx) => {
        await tx.insert(scoringRuns).values(run);
        await enqueueMany(tx, chunk(ids, TASK_SIZE).map((c) => task(run.id, c)));
      });
      res.status(202).json({ ...run, tasks: Math.ceil(ids.length / TASK_SIZE) });
    }),
  );

  app.get(
    '/admin/scoring/runs',
    admin,
    ah(async (_req, res) => {
      const runs = await db.select().from(scoringRuns).orderBy(asc(scoringRuns.createdAt));
      const out = [];
      for (const r of runs) {
        const missing = r.status === 'RUNNING' ? (await missingSheetIds(pool, r.keyVersions)).length : 0;
        out.push({ ...r, scored: r.total - missing });
      }
      res.json(out);
    }),
  );

  /** Invariants 4 and 5 from scoring's side. */
  app.get(
    '/admin/scoring/check',
    admin,
    ah(async (_req, res) => {
      const q = async (s: string) => (await pool.query(s)).rows[0];
      res.json({
        sheets: (await q(`SELECT count(*)::int n FROM sheets`)).n,
        scoredTwiceSameKey: (await q(`SELECT count(*)::int n FROM (SELECT sheet_id, key_version FROM scores GROUP BY 1,2 HAVING count(*)>1) x`)).n,
        finalWithoutTrace: (
          await q(`SELECT count(*)::int n FROM final_scores f
                     LEFT JOIN sheets s ON s.sheet_id=f.sheet_id
                     LEFT JOIN answer_keys k ON k.shift=f.shift AND k.version=f.key_version
                     LEFT JOIN norm_versions n ON n.version=f.norm_version
                    WHERE s.sheet_id IS NULL OR k.version IS NULL OR n.version IS NULL`)
        ).n,
        normVersions: await db.select().from(normVersions).orderBy(asc(normVersions.version)),
      });
    }),
  );

  /** Full trace of one candidate's marks. */
  app.get(
    '/admin/scores/:applicantId',
    admin,
    ah(async (req, res) => {
      const [sheet] = await db.select().from(sheets).where(eq(sheets.applicantId, req.params.applicantId));
      if (!sheet) throw new HttpError(404, 'no sheet for candidate');
      const all = await db.select().from(scores).where(eq(scores.sheetId, sheet.sheetId)).orderBy(asc(scores.keyVersion));
      const finals = await db.select().from(finalScores).where(eq(finalScores.applicantId, req.params.applicantId)).orderBy(asc(finalScores.normVersion));
      res.json({ sheet: { ...sheet, answers: undefined }, scoresByKeyVersion: all, finals });
    }),
  );

  app.get('/admin/shifts', admin, ah(async (_req, res) => res.json(await db.select().from(shiftStatus))));
  app.get(
    '/admin/scoring/provisional/:applicantId',
    admin,
    ah(async (req, res) => {
      const [sheet] = await db.select().from(sheets).where(eq(sheets.applicantId, req.params.applicantId));
      if (!sheet) throw new HttpError(404, 'no sheet');
      const k = await latestKey(db, sheet.shift, 'PROVISIONAL');
      const [s] = k ? await db.select().from(scores).where(and(eq(scores.sheetId, sheet.sheetId), eq(scores.keyVersion, k.version))) : [];
      res.json({ keyVersion: k?.version ?? null, score: s ?? null });
    }),
  );

  listen(app, envInt('PORT', 3005));
  void inArray;
}

function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

function task(runId: string, sheetIds: string[]) {
  return { type: EVENTS.JOB_SCORING, key: runId, data: { runId, sheetIds }, queue: QUEUES.SCORING, priority: PRIORITY.BULK };
}

main().catch((err) => {
  logger.fatal({ err }, 'scoring service failed to start');
  process.exit(1);
});
