import { sql } from 'drizzle-orm';
import { boolean, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { outbox, inbox } from '../../packages/core/schema';

/** Roll number -> candidate, from seat.assigned events. */
export const rolls = pgTable(
  'rolls',
  {
    rollNo: text('roll_no').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    centreId: integer('centre_id').notNull(),
    active: boolean('active').notNull(),
  },
  (t) => [index('rolls_applicant_idx').on(t.applicantId)],
);

export const batches = pgTable(
  'batches',
  {
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    expectedSheets: integer('expected_sheets').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.hubId, t.batchId] })],
);

/** Each part of a batch we have received. Resuming = sending what is missing. */
export const uploads = pgTable(
  'uploads',
  {
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    sheetNo: integer('sheet_no').notNull(),
    sha256: text('sha256').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.hubId, t.batchId, t.sheetNo] })],
);

/**
 * One row per distinct sheet image (content hash). Uploading the same image
 * again, in any batch from any hub, finds this row: invariant 4.
 *
 * status: RECEIVED -> READ -> FORWARDED
 *                  -> NEEDS_REVIEW (unreadable marks, unknown roll) -> READ
 *                  -> CORRUPT (cannot be parsed)
 *         READ -> HELD (attendance not known yet) -> FORWARDED | FLAGGED_ABSENT
 *         a second different image for the same roll -> DUPLICATE_ROLL
 */
export const sheets = pgTable(
  'sheets',
  {
    id: uuid('id').primaryKey(),
    sha256: text('sha256').notNull().unique(),
    imageKey: text('image_key').notNull(),
    rollNo: text('roll_no'),
    shift: integer('shift'),
    answers: text('answers'),
    source: text('source'),
    status: text('status').notNull(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    forwardedAt: timestamp('forwarded_at', { withTimezone: true }),
  },
  (t) => [
    index('sheets_status_idx').on(t.status, t.shift),
    // one accepted sheet per roll number
    uniqueIndex('sheets_one_per_roll').on(t.rollNo).where(sql`status IN ('READ','HELD','FORWARDED','FLAGGED_ABSENT','NEEDS_REVIEW') AND roll_no IS NOT NULL`),
  ],
);

/** Latest attendance per roll; `seq` orders reports that arrive out of order. */
export const attendance = pgTable('attendance', {
  rollNo: text('roll_no').primaryKey(),
  shift: integer('shift').notNull(),
  centreId: integer('centre_id').notNull(),
  present: boolean('present').notNull(),
  seq: integer('seq').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
});

/** Work for people: unreadable, corrupt, absent-but-sheet, duplicate roll. */
export const reviewItems = pgTable('review_items', {
  sheetId: uuid('sheet_id').primaryKey(),
  reason: text('reason').notNull(),
  status: text('status').notNull(), // OPEN | RESOLVED | DISMISSED
  shift: integer('shift'),
  resolution: text('resolution'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
});

export const shiftClosures = pgTable('shift_closures', {
  shift: integer('shift').primaryKey(),
  closedAt: timestamp('closed_at', { withTimezone: true }).notNull(),
  sheetCount: integer('sheet_count').notNull(),
  forced: boolean('forced').notNull(),
  note: text('note'),
});
