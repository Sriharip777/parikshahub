import { boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, serial, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { outbox, inbox } from '../../packages/core/schema';

export const sheets = pgTable(
  'sheets',
  {
    sheetId: uuid('sheet_id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: integer('shift').notNull(),
    answers: text('answers').notNull(),
    imageKey: text('image_key').notNull(),
    source: text('source').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex('one_sheet_per_candidate').on(t.applicantId), index('sheets_shift_idx').on(t.shift)],
);

/** Answer keys are data with versions, never code. */
export const answerKeys = pgTable(
  'answer_keys',
  {
    shift: integer('shift').notNull(),
    version: integer('version').notNull(),
    stage: text('stage').notNull(), // PROVISIONAL | FINAL
    answers: jsonb('answers').$type<string[][]>().notNull(),
    changes: jsonb('changes').$type<{ q: number; before: string[]; after: string[]; reason: string }[]>().notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.shift, t.version] })],
);

/**
 * A sheet is scored at most once per key version (primary key): re-delivered
 * or re-run scoring tasks cannot double-score. Invariant 4 + 5.
 */
export const scores = pgTable(
  'scores',
  {
    sheetId: uuid('sheet_id').notNull(),
    shift: integer('shift').notNull(),
    keyVersion: integer('key_version').notNull(),
    raw: doublePrecision('raw').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    dropped: integer('dropped').notNull(),
    scoredAt: timestamp('scored_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.keyVersion] }), index('scores_shift_version_idx').on(t.shift, t.keyVersion)],
);

export const shiftStatus = pgTable('shift_status', {
  shift: integer('shift').primaryKey(),
  complete: boolean('complete').notNull(),
  sheetCount: integer('sheet_count').notNull(),
});

/** A final scoring run: re-score against final keys, then normalise. */
export const scoringRuns = pgTable('scoring_runs', {
  id: uuid('id').primaryKey(),
  keyVersions: jsonb('key_versions').$type<Record<string, number>>().notNull(),
  reason: text('reason').notNull(),
  // fault injection for the "normalisation was wrong" scenario
  statsBug: jsonb('stats_bug').$type<{ shift: number } | null>(),
  status: text('status').notNull(), // RUNNING | NORMALISED | FAILED
  total: integer('total').notNull(),
  normVersion: integer('norm_version'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  lastProgressAt: timestamp('last_progress_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const normVersions = pgTable('norm_versions', {
  version: serial('version').primaryKey(),
  runId: uuid('run_id').notNull().unique(),
  keyVersions: jsonb('key_versions').$type<Record<string, number>>().notNull(),
  shiftStats: jsonb('shift_stats').$type<Record<string, { mean: number; sd: number; n: number }>>().notNull(),
  overall: jsonb('overall').$type<{ mean: number; sd: number; n: number }>().notNull(),
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

/** Every final mark, with what produced it: sheet, key version, norm version. */
export const finalScores = pgTable(
  'final_scores',
  {
    normVersion: integer('norm_version').notNull(),
    applicantId: uuid('applicant_id').notNull(),
    sheetId: uuid('sheet_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: integer('shift').notNull(),
    keyVersion: integer('key_version').notNull(),
    raw: doublePrecision('raw').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    normalised: doublePrecision('normalised').notNull(),
    explanation: jsonb('explanation').$type<string[]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.normVersion, t.applicantId] })],
);
