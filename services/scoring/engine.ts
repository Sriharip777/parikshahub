import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type pg from 'pg';
import type { Db } from '../../packages/core/db';
import { EVENTS, type ScoreEntry, type ScoresFinalisedV1 } from '../../packages/core/events';
import { logger } from '../../packages/core/logger';
import { enqueueMany, type OutboxMessage } from '../../packages/core/outbox';
import { explainKeyChange, normalise, round2, scoreSheet, stats, type Key, type Stats } from './marking';
import { answerKeys, finalScores, normVersions, scores, scoringRuns, sheets } from './schema';

const FINALISE_LOCK = 724_300;

export async function keyOf(db: Db, shift: number, version: number): Promise<Key | null> {
  const [k] = await db.select().from(answerKeys).where(and(eq(answerKeys.shift, shift), eq(answerKeys.version, version)));
  return k?.answers ?? null;
}

export async function latestKey(db: Db, shift: number, stage?: 'PROVISIONAL' | 'FINAL') {
  const [k] = await db
    .select()
    .from(answerKeys)
    .where(stage ? and(eq(answerKeys.shift, shift), eq(answerKeys.stage, stage)) : eq(answerKeys.shift, shift))
    .orderBy(desc(answerKeys.version))
    .limit(1);
  return k ?? null;
}

/** Score sheets against one key version each. Re-running is a no-op (PK). */
export async function scoreSheets(db: Db, sheetIds: string[], keyVersions: Record<string, number>, now: Date): Promise<number> {
  if (!sheetIds.length) return 0;
  const rows = await db.select().from(sheets).where(inArray(sheets.sheetId, sheetIds));
  const keys = new Map<number, Key>();
  for (const s of [1, 2, 3]) {
    const v = keyVersions[String(s)];
    if (v) keys.set(s, (await keyOf(db, s, v))!);
  }
  const values = rows
    .filter((r) => keys.has(r.shift))
    .map((r) => ({ sheetId: r.sheetId, shift: r.shift, keyVersion: keyVersions[String(r.shift)], ...scoreSheet(r.answers, keys.get(r.shift)!), scoredAt: now }));
  if (!values.length) return 0;
  const inserted = await db.insert(scores).values(values).onConflictDoNothing().returning({ id: scores.sheetId });
  return inserted.length;
}

/** Sheets still without a score for the run's key version of their shift. */
export async function missingSheetIds(pool: pg.Pool, keyVersions: Record<string, number>, limit = 1_000_000): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT s.sheet_id FROM sheets s
       LEFT JOIN scores sc ON sc.sheet_id = s.sheet_id AND sc.key_version = ($1::jsonb ->> s.shift::text)::int
      WHERE sc.sheet_id IS NULL ORDER BY s.sheet_id LIMIT $2`,
    [JSON.stringify(keyVersions), limit],
  );
  return rows.map((r) => r.sheet_id);
}

/**
 * Normalise once every sheet has a score for the final keys. Idempotent and
 * serialised: concurrent workers finishing the last tasks race here safely.
 */
export async function maybeFinalise(db: Db, pool: pg.Pool, runId: string, now: Date): Promise<boolean> {
  const [run0] = await db.select().from(scoringRuns).where(eq(scoringRuns.id, runId));
  if (!run0 || run0.status !== 'RUNNING') return false;
  if ((await missingSheetIds(pool, run0.keyVersions, 1)).length) return false;

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${FINALISE_LOCK})`);
    const [run] = await tx.select().from(scoringRuns).where(eq(scoringRuns.id, runId)).for('update');
    if (run.status !== 'RUNNING') return false;

    const { rows } = await pool.query(
      `SELECT s.sheet_id, s.applicant_id, s.roll_no, s.shift, s.answers, s.image_key, s.source,
              sc.raw, sc.correct, sc.wrong, sc.blank, sc.key_version
         FROM sheets s JOIN scores sc ON sc.sheet_id = s.sheet_id AND sc.key_version = ($1::jsonb ->> s.shift::text)::int
        ORDER BY s.applicant_id`,
      [JSON.stringify(run.keyVersions)],
    );
    // stats per shift and overall, from the raw marks of this run
    const shiftStats: Record<string, Stats> = {};
    for (const s of [1, 2, 3]) {
      let inShift = rows.filter((r) => r.shift === s);
      // injected fault (scenario 14): a buggy stats query that skipped manually reviewed sheets
      if (run.statsBug?.shift === s) inShift = inShift.filter((r) => r.source !== 'MANUAL');
      shiftStats[String(s)] = stats(inShift.map((r) => r.raw));
    }
    const overall = stats(rows.map((r) => r.raw));

    // what this candidate saw before: previous final, or the provisional key
    const [prevNorm] = await tx.select().from(normVersions).orderBy(desc(normVersions.version)).limit(1);
    const prevById = new Map<string, typeof finalScores.$inferSelect>();
    if (prevNorm) {
      for (const p of await tx.select().from(finalScores).where(eq(finalScores.normVersion, prevNorm.version))) prevById.set(p.applicantId, p);
    }
    const keyCache = new Map<string, Key | null>();
    const getKey = async (shift: number, version: number) => {
      const k = `${shift}:${version}`;
      if (!keyCache.has(k)) keyCache.set(k, await keyOf(tx as unknown as Db, shift, version));
      return keyCache.get(k)!;
    };
    const provisional = new Map<number, number>();
    for (const s of [1, 2, 3]) {
      const [p] = await tx
        .select({ v: answerKeys.version })
        .from(answerKeys)
        .where(and(eq(answerKeys.shift, s), eq(answerKeys.stage, 'PROVISIONAL')))
        .orderBy(desc(answerKeys.version))
        .limit(1);
      if (p) provisional.set(s, p.v);
    }

    const [nv] = await tx
      .insert(normVersions)
      .values({ runId: run.id, keyVersions: run.keyVersions, shiftStats, overall, reason: run.reason, createdAt: now })
      .returning({ version: normVersions.version });

    const entries: ScoreEntry[] = [];
    for (const r of rows) {
      const st = shiftStats[String(r.shift)];
      const normalised = normalise(r.raw, st, overall);
      const prev = prevById.get(r.applicant_id);
      const explanation: string[] = [];
      const baseVersion = prev ? prev.keyVersion : provisional.get(r.shift);
      if (baseVersion !== undefined && baseVersion !== r.key_version) {
        explanation.push(...explainKeyChange(r.answers, await getKey(r.shift, baseVersion), (await getKey(r.shift, r.key_version))!, r.shift));
      }
      if (prev && prev.normalised !== normalised) {
        const ps = prevNorm.shiftStats[String(r.shift)];
        explanation.push(
          `Normalisation v${prevNorm.version} -> v${nv.version} (${run.reason}): shift ${r.shift} mean ${round2(ps.mean)} -> ${round2(st.mean)}, ` +
            `SD ${round2(ps.sd)} -> ${round2(st.sd)}; your normalised mark ${prev.normalised} -> ${normalised}`,
        );
      }
      entries.push({
        applicantId: r.applicant_id,
        rollNo: r.roll_no,
        shift: r.shift,
        sheetId: r.sheet_id,
        imageKey: r.image_key,
        keyVersion: r.key_version,
        raw: r.raw,
        correct: r.correct,
        wrong: r.wrong,
        blank: r.blank,
        normalised,
        explanation,
      });
    }

    for (let i = 0; i < entries.length; i += 2000) {
      await tx.insert(finalScores).values(
        entries.slice(i, i + 2000).map((e) => ({
          normVersion: nv.version,
          applicantId: e.applicantId,
          sheetId: e.sheetId,
          rollNo: e.rollNo,
          shift: e.shift,
          keyVersion: e.keyVersion,
          raw: e.raw,
          correct: e.correct,
          wrong: e.wrong,
          blank: e.blank,
          normalised: e.normalised,
          explanation: e.explanation,
        })),
      );
    }

    const PART = 1000;
    const parts = Math.max(1, Math.ceil(entries.length / PART));
    const msgs: OutboxMessage[] = [];
    for (let p = 0; p < parts; p++) {
      msgs.push({
        type: EVENTS.SCORES_BATCH,
        key: `norm-${nv.version}`,
        data: { normVersion: nv.version, part: p + 1, parts, entries: entries.slice(p * PART, (p + 1) * PART) },
      });
    }
    const fin: ScoresFinalisedV1 = {
      normVersion: nv.version,
      total: entries.length,
      parts,
      reason: run.reason,
      keyVersions: run.keyVersions,
      stats: Object.fromEntries(Object.entries(shiftStats).map(([k, v]) => [k, { ...v, n: v.n }])),
    };
    msgs.push({ type: EVENTS.SCORES_FINALISED, key: `norm-${nv.version}`, data: fin });
    await enqueueMany(tx, msgs, 50);

    await tx.update(scoringRuns).set({ status: 'NORMALISED', normVersion: nv.version, completedAt: now }).where(eq(scoringRuns.id, run.id));
    logger.info({ runId, normVersion: nv.version, candidates: entries.length }, 'scoring run normalised');
    return true;
  });
}
