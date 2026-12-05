import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../../packages/core/auth';
import { boot, mountCommonAdmin } from '../../packages/core/boot';
import { env, envInt } from '../../packages/core/config';
import type { Db } from '../../packages/core/db';
import { EVENTS, type ApplicantRegisteredV1, type ResultEntry, type ResultScheduledV1, type ScoresBatchV1, type ScoresFinalisedV1 } from '../../packages/core/events';
import { ah, createApp, hmacSign, HttpError, listen } from '../../packages/core/http';
import { applyOnce } from '../../packages/core/inbox';
import { logger } from '../../packages/core/logger';
import { enqueueMany, type OutboxMessage } from '../../packages/core/outbox';
import { consume } from '../../packages/core/rabbit';
import { buildMerit, meritHash, type MeritInput } from './merit';
import { candidates, deliveries, departments, merit, revisions, scoreEntries, scoreVersions } from './schema';

const SERVICE = 'results';
const CONSUMER = 'results.inputs';

async function main() {
  const ctx = await boot(SERVICE);
  const { db, clock, pool } = ctx;
  const authSecret = env('AUTH_SECRET');

  await consume(
    ctx.rabbit,
    { queue: CONSUMER, bindings: [EVENTS.APPLICANT_REGISTERED, EVENTS.SCORES_BATCH, EVENTS.SCORES_FINALISED], prefetch: 20 },
    async (ev) => {
      await applyOnce(db, CONSUMER, ev, async (tx) => {
        if (ev.type === EVENTS.APPLICANT_REGISTERED) {
          const d = ev.data as ApplicantRegisteredV1;
          await tx.insert(candidates).values({ applicantId: d.applicantId, dateOfBirth: d.dateOfBirth }).onConflictDoNothing();
        } else if (ev.type === EVENTS.SCORES_BATCH) {
          const d = ev.data as ScoresBatchV1;
          await tx
            .insert(scoreEntries)
            .values(d.entries.map((e) => ({ normVersion: d.normVersion, applicantId: e.applicantId, rollNo: e.rollNo, shift: e.shift, sheetId: e.sheetId, keyVersion: e.keyVersion, raw: e.raw, correct: e.correct, wrong: e.wrong, normalised: e.normalised, explanation: e.explanation })))
            .onConflictDoNothing();
        } else {
          const d = ev.data as ScoresFinalisedV1;
          await tx
            .insert(scoreVersions)
            .values({ normVersion: d.normVersion, total: d.total, reason: d.reason, stats: d.stats, keyVersions: d.keyVersions })
            .onConflictDoNothing();
        }
      });
    },
  );

  const versionComplete = async (normVersion: number) => {
    const [v] = await db.select().from(scoreVersions).where(eq(scoreVersions.normVersion, normVersion));
    if (!v) return { complete: false, have: 0, total: null as number | null };
    const [{ n }] = (await pool.query('SELECT count(*)::int n FROM score_entries WHERE norm_version=$1', [normVersion])).rows;
    return { complete: n === v.total, have: n, total: v.total };
  };

  async function meritInputs(d: Db, normVersion: number): Promise<MeritInput[]> {
    const { rows } = await pool.query(
      `SELECT e.applicant_id, e.roll_no, e.shift, e.raw, e.normalised, e.correct, e.wrong, c.date_of_birth
         FROM score_entries e LEFT JOIN candidates c ON c.applicant_id = e.applicant_id WHERE e.norm_version = $1`,
      [normVersion],
    );
    void d;
    const missing = rows.filter((r) => !r.date_of_birth).length;
    if (missing) throw new HttpError(409, `${missing} candidates without date of birth yet; retry shortly`);
    return rows.map((r) => ({ applicantId: r.applicant_id, rollNo: r.roll_no, shift: r.shift, raw: r.raw, normalised: r.normalised, correct: r.correct, wrong: r.wrong, dateOfBirth: r.date_of_birth }));
  }

  // Delivery loop: signed POSTs to each department, back-off up to an hour, never dropped.
  const deliver = async () => {
    try {
      const now = await clock.now();
      const due = await db
        .select()
        .from(deliveries)
        .where(and(eq(deliveries.status, 'PENDING'), lte(deliveries.nextAttemptAt, now)))
        .orderBy(asc(deliveries.seq))
        .limit(50);
      const depts = new Map((await db.select().from(departments)).map((d) => [d.id, d]));
      const blocked = new Set<string>(); // keep per-department order: stop at first failure
      for (const d of due) {
        if (blocked.has(d.departmentId)) continue;
        const dept = depts.get(d.departmentId)!;
        const body = JSON.stringify({ deliveryId: d.id, seq: d.seq, ...(d.payload as object) });
        try {
          const res = await fetch(dept.webhookUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-ph-signature': hmacSign(dept.secret, body), 'x-ph-delivery-id': d.id, 'x-ph-seq': String(d.seq) },
            body,
            signal: AbortSignal.timeout(5000),
          });
          if (res.status >= 300) throw new Error(`department answered ${res.status}`);
          await db.update(deliveries).set({ status: 'DELIVERED', deliveredAt: now, attempts: d.attempts + 1 }).where(eq(deliveries.id, d.id));
        } catch (err) {
          blocked.add(d.departmentId);
          const attempts = d.attempts + 1;
          const backoff = Math.min(3_600_000, 5000 * 2 ** Math.min(attempts, 20));
          if (attempts >= 8 && !d.alerted) logger.error({ department: d.departmentId, seq: d.seq, attempts }, 'ALERT department endpoint failing; still retrying');
          await db
            .update(deliveries)
            .set({ attempts, lastError: String(err), nextAttemptAt: new Date(now.getTime() + backoff), alerted: d.alerted || attempts >= 8 })
            .where(eq(deliveries.id, d.id));
        }
      }
    } catch (err) {
      logger.error({ err: String(err) }, 'delivery loop failed');
    }
    setTimeout(deliver, 1000);
  };
  void deliver();

  const app = createApp();
  const admin = mountCommonAdmin(app, ctx, SERVICE);

  app.post(
    '/admin/departments/seed',
    admin,
    ah(async (req, res) => {
      const p = z.object({ count: z.number().int().min(1).max(100).default(40), totalPosts: z.number().int().min(1).default(3200), webhookBase: z.string().default(env('DEPT_WEBHOOK_BASE', 'http://dept-sim:4006/hooks')) }).parse(req.body);
      const per = Math.floor(p.totalPosts / p.count);
      const rows = Array.from({ length: p.count }, (_, i) => {
        const id = `D${String(i + 1).padStart(2, '0')}`;
        return { id, name: `Department ${i + 1}`, posts: per + (i < p.totalPosts - per * p.count ? 1 : 0), webhookUrl: `${p.webhookBase}/${id}`, secret: `${env('DEPT_SECRET_PREFIX', 'dept-secret-')}${id}` };
      });
      await db.insert(departments).values(rows).onConflictDoNothing();
      res.json({ departments: rows.length, posts: rows.reduce((s, r) => s + r.posts, 0) });
    }),
  );

  /**
   * Create a revision: merit list + selections from a complete score version,
   * scheduled to go live at `publishAt`. A correction is simply a later
   * revision with a reason; nothing published is ever edited in place.
   */
  app.post(
    '/admin/revisions',
    admin,
    ah(async (req, res) => {
      const p = z.object({ normVersion: z.number().int().optional(), reason: z.string().min(3), publishAt: z.string().datetime() }).parse(req.body);
      const now = await clock.now();
      const normVersion = p.normVersion ?? (await db.select().from(scoreVersions).orderBy(desc(scoreVersions.normVersion)).limit(1))[0]?.normVersion;
      if (!normVersion) throw new HttpError(409, 'no final scores yet');
      const c = await versionComplete(normVersion);
      if (!c.complete) throw new HttpError(409, `scores v${normVersion} incomplete: ${c.have}/${c.total}`);
      const publishAt = new Date(p.publishAt);
      const [prev] = await db.select().from(revisions).orderBy(desc(revisions.revision)).limit(1);
      if (prev?.normVersion === normVersion) throw new HttpError(409, `revision ${prev.revision} already uses scores v${normVersion}`);
      if (!prev && publishAt < now) throw new HttpError(400, 'the first publication must be scheduled in the future');

      const depts = await db.select().from(departments);
      const rows = buildMerit(await meritInputs(db, normVersion), depts);
      const hash = meritHash(rows);
      const explain = new Map((await db.select({ a: scoreEntries.applicantId, x: scoreEntries.explanation }).from(scoreEntries).where(eq(scoreEntries.normVersion, normVersion))).map((r) => [r.a, r.x]));
      const sheetOf = new Map((await db.select({ a: scoreEntries.applicantId, s: scoreEntries.sheetId, k: scoreEntries.keyVersion }).from(scoreEntries).where(eq(scoreEntries.normVersion, normVersion))).map((r) => [r.a, r]));
      const prevRows = prev ? new Map((await db.select().from(merit).where(eq(merit.revision, prev.revision))).map((r) => [r.applicantId, r])) : new Map();

      const out = await db.transaction(async (tx) => {
        const [rev] = await tx.insert(revisions).values({ normVersion, reason: p.reason, publishAt, meritHash: hash, total: rows.length, createdAt: now }).returning();
        for (let i = 0; i < rows.length; i += 2000) await tx.insert(merit).values(rows.slice(i, i + 2000).map((r) => ({ revision: rev.revision, ...r })));

        const entries: ResultEntry[] = rows.map((r) => {
          const old = prevRows.get(r.applicantId);
          const changed = !!old && (old.rank !== r.rank || old.normalised !== r.normalised || old.selectedDepartment !== r.selectedDepartment);
          return {
            applicantId: r.applicantId,
            rollNo: r.rollNo,
            shift: r.shift as 1 | 2 | 3,
            raw: r.raw,
            normalised: r.normalised,
            correct: r.correct,
            wrong: r.wrong,
            rank: r.rank,
            selectedDepartment: r.selectedDepartment,
            explanation: [
              ...(explain.get(r.applicantId) ?? []),
              ...(old && old.rank !== r.rank ? [`Rank ${old.rank} -> ${r.rank}`] : []),
              ...(old && old.selectedDepartment !== r.selectedDepartment ? [`Selection ${old.selectedDepartment ?? 'none'} -> ${r.selectedDepartment ?? 'none'}`] : []),
            ],
            keyVersion: sheetOf.get(r.applicantId)!.k,
            normVersion,
            sheetId: sheetOf.get(r.applicantId)!.s,
            changed,
          };
        });
        const PART = 1000;
        const parts = Math.max(1, Math.ceil(entries.length / PART));
        const msgs: OutboxMessage[] = [];
        for (let k = 0; k < parts; k++) {
          msgs.push({ type: EVENTS.RESULT_BATCH, key: `rev-${rev.revision}`, data: { revision: rev.revision, part: k + 1, parts, entries: entries.slice(k * PART, (k + 1) * PART) } });
        }
        const sched: ResultScheduledV1 = { revision: rev.revision, publishAt: publishAt.toISOString(), reason: p.reason, total: rows.length, parts, meritHash: hash, normVersion };
        msgs.push({ type: EVENTS.RESULT_SCHEDULED, key: `rev-${rev.revision}`, data: sched });
        await enqueueMany(tx, msgs, 50);

        // Department notifications: all on the first revision, then only the
        // departments whose selection list changed. Sent from publishAt.
        let notified = 0;
        for (const d of depts) {
          const sel = rows.filter((r) => r.selectedDepartment === d.id);
          const prevSel = [...prevRows.values()].filter((r) => r.selectedDepartment === d.id);
          const key = (x: { applicantId: string; rank: number }) => `${x.applicantId}:${x.rank}`;
          const now_ = new Set(sel.map(key));
          const before = new Set(prevSel.map(key));
          const differs = !prev || now_.size !== before.size || [...now_].some((k) => !before.has(k));
          if (!differs) continue;
          const prevIds = new Set(prevSel.map((r) => r.applicantId));
          const nowIds = new Set(sel.map((r) => r.applicantId));
          await tx.insert(deliveries).values({
            id: randomUUID(),
            departmentId: d.id,
            revision: rev.revision,
            status: 'PENDING',
            nextAttemptAt: publishAt,
            payload: {
              type: prev ? 'selection.revised' : 'selection.published',
              department: d.id,
              revision: rev.revision,
              reason: p.reason,
              publishAt: publishAt.toISOString(),
              selected: sel.map((r) => ({ rollNo: r.rollNo, applicantId: r.applicantId, rank: r.rank, normalised: r.normalised })),
              added: sel.filter((r) => !prevIds.has(r.applicantId)).map((r) => r.applicantId),
              removed: prevSel.filter((r) => !nowIds.has(r.applicantId)).map((r) => r.applicantId),
            },
          });
          notified++;
        }
        return { ...rev, departmentsNotified: notified, changedCandidates: entries.filter((e) => e.changed).length };
      });
      res.status(201).json(out);
    }),
  );

  app.get('/admin/revisions', admin, ah(async (_req, res) => res.json(await db.select().from(revisions).orderBy(asc(revisions.revision)))));

  app.get(
    '/admin/merit/:revision',
    admin,
    ah(async (req, res) => {
      const rows = await db.select().from(merit).where(eq(merit.revision, Number(req.params.revision))).orderBy(asc(merit.rank)).limit(Number(req.query.limit ?? 100));
      res.json(rows);
    }),
  );

  // Scenario 18: lose the merit list, rebuild it from history, compare.
  app.delete(
    '/admin/merit/:revision',
    admin,
    ah(async (req, res) => {
      const r = await db.delete(merit).where(eq(merit.revision, Number(req.params.revision))).returning({ a: merit.applicantId });
      res.json({ deleted: r.length });
    }),
  );
  app.post(
    '/admin/merit/:revision/rebuild',
    admin,
    ah(async (req, res) => {
      const revNo = Number(req.params.revision);
      const [rev] = await db.select().from(revisions).where(eq(revisions.revision, revNo));
      if (!rev) throw new HttpError(404, 'no such revision');
      const depts = await db.select().from(departments);
      const rows = buildMerit(await meritInputs(db, rev.normVersion), depts);
      const hash = meritHash(rows);
      await db.transaction(async (tx) => {
        await tx.delete(merit).where(eq(merit.revision, revNo));
        for (let i = 0; i < rows.length; i += 2000) await tx.insert(merit).values(rows.slice(i, i + 2000).map((r) => ({ revision: revNo, ...r })));
      });
      res.json({ revision: revNo, rows: rows.length, rebuiltHash: hash, publishedHash: rev.meritHash, matches: hash === rev.meritHash });
    }),
  );

  app.get(
    '/admin/deliveries',
    admin,
    ah(async (_req, res) => {
      res.json((await pool.query(`SELECT department_id, revision, status, attempts, next_attempt_at, last_error FROM deliveries ORDER BY seq`)).rows);
    }),
  );

  // ---- department API (department login) ----
  const deptOnly = requireRole(authSecret, 'department', 'board');
  const ownDept = (res: import('express').Response, id: string) => {
    const c = res.locals.claims as { sub: string; role: string };
    if (c.role === 'department' && c.sub !== id) throw new HttpError(403, 'another department');
  };

  /** Current selections, only once the revision's minute has come. */
  app.get(
    '/departments/:id/selections',
    deptOnly,
    ah(async (req, res) => {
      ownDept(res, req.params.id);
      const now = await clock.now();
      const [rev] = await db.select().from(revisions).where(lte(revisions.publishAt, now)).orderBy(desc(revisions.revision)).limit(1);
      if (!rev) throw new HttpError(404, 'nothing published yet');
      const rows = await db
        .select({ rollNo: merit.rollNo, applicantId: merit.applicantId, rank: merit.rank, normalised: merit.normalised })
        .from(merit)
        .where(and(eq(merit.revision, rev.revision), eq(merit.selectedDepartment, req.params.id)))
        .orderBy(asc(merit.rank));
      res.json({ department: req.params.id, revision: rev.revision, reason: rev.reason, publishedAt: rev.publishAt, selected: rows });
    }),
  );

  /** Catch-up feed: every notification for this department after `after`. */
  app.get(
    '/departments/:id/feed',
    deptOnly,
    ah(async (req, res) => {
      ownDept(res, req.params.id);
      const now = await clock.now();
      const rows = await db
        .select()
        .from(deliveries)
        .where(and(eq(deliveries.departmentId, req.params.id), gt(deliveries.seq, Number(req.query.after ?? 0))))
        .orderBy(asc(deliveries.seq));
      const revs = new Map((await db.select().from(revisions)).map((r) => [r.revision, r.publishAt]));
      res.json(rows.filter((r) => revs.get(r.revision)! <= now).map((r) => ({ seq: r.seq, deliveryId: r.id, ...(r.payload as object) })));
    }),
  );

  listen(app, envInt('PORT', 3006));
}

main().catch((err) => {
  logger.fatal({ err }, 'results service failed to start');
  process.exit(1);
});
