import { and, eq, inArray, ne } from 'drizzle-orm';
import type { Db, Tx } from '../../packages/core/db';
import { EVENTS, type SheetReadyV1 } from '../../packages/core/events';
import { logger } from '../../packages/core/logger';
import { decodeSheet } from '../../packages/core/omr';
import { enqueueEvent } from '../../packages/core/outbox';
import type { ObjectStore } from '../../packages/core/s3';
import { attendance, reviewItems, rolls, sheets } from './schema';

type Sheet = typeof sheets.$inferSelect;

async function openReview(tx: Tx, sheetId: string, reason: string, shift: number | null, now: Date) {
  await tx
    .insert(reviewItems)
    .values({ sheetId, reason, status: 'OPEN', shift, createdAt: now })
    .onConflictDoUpdate({ target: reviewItems.sheetId, set: { reason, status: 'OPEN', shift } });
}

/**
 * Attendance gate. A sheet goes to scoring only for a candidate marked
 * present. No attendance yet: the sheet waits (HELD) - it is not lost and not
 * scored. Marked absent: flagged for a person, never scored.
 */
export async function gate(tx: Tx, sheet: Sheet, now: Date): Promise<string> {
  const [att] = await tx.select().from(attendance).where(eq(attendance.rollNo, sheet.rollNo!));
  if (!att) {
    await tx.update(sheets).set({ status: 'HELD', reason: 'AWAITING_ATTENDANCE' }).where(eq(sheets.id, sheet.id));
    return 'HELD';
  }
  if (!att.present) {
    await tx.update(sheets).set({ status: 'FLAGGED_ABSENT', reason: 'SHEET_FOR_ABSENT_CANDIDATE' }).where(eq(sheets.id, sheet.id));
    await openReview(tx, sheet.id, 'SHEET_FOR_ABSENT_CANDIDATE', sheet.shift, now);
    logger.warn({ sheetId: sheet.id, rollNo: sheet.rollNo }, 'ALERT sheet uploaded for a candidate marked absent');
    return 'FLAGGED_ABSENT';
  }
  const [roll] = await tx.select().from(rolls).where(eq(rolls.rollNo, sheet.rollNo!));
  await tx.update(sheets).set({ status: 'FORWARDED', reason: null, forwardedAt: now }).where(eq(sheets.id, sheet.id));
  const data: SheetReadyV1 = {
    sheetId: sheet.id,
    applicantId: roll.applicantId,
    rollNo: sheet.rollNo!,
    shift: sheet.shift as 1 | 2 | 3,
    answers: sheet.answers!,
    imageKey: sheet.imageKey,
    sha256: sheet.sha256,
    source: (sheet.source ?? 'MACHINE') as 'MACHINE' | 'MANUAL',
  };
  await enqueueEvent(tx, { type: EVENTS.SHEET_READY, key: roll.applicantId, data });
  return 'FORWARDED';
}

/**
 * Machine-read one sheet. Never throws for a bad image: a corrupt sheet is
 * recorded, sent to people and announced, and the queue moves on.
 */
export async function readSheet(db: Db, store: ObjectStore, sheetId: string, now: Date): Promise<string> {
  const [s0] = await db.select().from(sheets).where(eq(sheets.id, sheetId));
  if (!s0 || s0.status !== 'RECEIVED') return 'already-read';
  const bytes = await store.get(s0.imageKey); // storage errors throw -> retried
  let face: ReturnType<typeof decodeSheet> | null = null;
  let error = '';
  try {
    face = decodeSheet(bytes);
  } catch (err) {
    error = String((err as Error).message);
  }

  return db.transaction(async (tx) => {
    const [s] = await tx.select().from(sheets).where(eq(sheets.id, sheetId)).for('update');
    if (s.status !== 'RECEIVED') return 'already-read';
    if (!face) {
      await tx.update(sheets).set({ status: 'CORRUPT', reason: error }).where(eq(sheets.id, s.id));
      await openReview(tx, s.id, `CORRUPT_IMAGE: ${error}`, null, now);
      logger.error({ sheetId: s.id, error }, 'ALERT corrupt sheet image sent to review');
      return 'CORRUPT';
    }
    const [roll] = await tx.select().from(rolls).where(eq(rolls.rollNo, face.rollNo));
    // another accepted sheet already holds this roll number?
    const [other] = await tx
      .select({ id: sheets.id })
      .from(sheets)
      .where(and(eq(sheets.rollNo, face.rollNo), ne(sheets.id, s.id), inArray(sheets.status, ['READ', 'HELD', 'FORWARDED', 'FLAGGED_ABSENT', 'NEEDS_REVIEW'])));
    if (other) {
      await tx.update(sheets).set({ status: 'DUPLICATE_ROLL', rollNo: face.rollNo, shift: face.shift, answers: face.answers, reason: `same roll as ${other.id}` }).where(eq(sheets.id, s.id));
      await openReview(tx, s.id, 'SECOND_DIFFERENT_SHEET_FOR_ROLL', face.shift, now);
      return 'DUPLICATE_ROLL';
    }
    const base = { rollNo: face.rollNo, shift: face.shift, answers: face.answers, source: 'MACHINE' };
    if (!roll || !roll.active || roll.shift !== face.shift) {
      await tx.update(sheets).set({ ...base, status: 'NEEDS_REVIEW', reason: 'UNKNOWN_OR_INACTIVE_ROLL' }).where(eq(sheets.id, s.id));
      await openReview(tx, s.id, 'UNKNOWN_OR_INACTIVE_ROLL', face.shift, now);
      return 'NEEDS_REVIEW';
    }
    if (face.answers.includes('?')) {
      await tx.update(sheets).set({ ...base, status: 'NEEDS_REVIEW', reason: 'UNREADABLE_MARKS' }).where(eq(sheets.id, s.id));
      await openReview(tx, s.id, 'UNREADABLE_MARKS', face.shift, now);
      return 'NEEDS_REVIEW';
    }
    await tx.update(sheets).set({ ...base, status: 'READ' }).where(eq(sheets.id, s.id));
    const [fresh] = await tx.select().from(sheets).where(eq(sheets.id, s.id));
    return gate(tx, fresh, now);
  });
}
