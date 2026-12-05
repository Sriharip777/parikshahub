import { bigserial, boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, serial, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export { outbox, inbox } from '../../packages/core/schema';

export const candidates = pgTable('candidates', {
  applicantId: uuid('applicant_id').primaryKey(),
  dateOfBirth: text('date_of_birth').notNull(),
});

/** Append-only copy of every final score version received (the history). */
export const scoreEntries = pgTable(
  'score_entries',
  {
    normVersion: integer('norm_version').notNull(),
    applicantId: uuid('applicant_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: integer('shift').notNull(),
    sheetId: uuid('sheet_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    raw: doublePrecision('raw').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    normalised: doublePrecision('normalised').notNull(),
    explanation: jsonb('explanation').$type<string[]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.normVersion, t.applicantId] })],
);

export const scoreVersions = pgTable('score_versions', {
  normVersion: integer('norm_version').primaryKey(),
  total: integer('total').notNull(),
  reason: text('reason').notNull(),
  stats: jsonb('stats').notNull(),
  keyVersions: jsonb('key_versions').notNull(),
});

export const departments = pgTable('departments', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  posts: integer('posts').notNull(),
  webhookUrl: text('webhook_url').notNull(),
  secret: text('secret').notNull(),
});

/** A published result is a numbered, immutable revision with a reason. */
export const revisions = pgTable('revisions', {
  revision: serial('revision').primaryKey(),
  normVersion: integer('norm_version').notNull(),
  reason: text('reason').notNull(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  meritHash: text('merit_hash').notNull(),
  total: integer('total').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

/** The merit list of a revision. Derived data: can be deleted and rebuilt. */
export const merit = pgTable(
  'merit',
  {
    revision: integer('revision').notNull(),
    applicantId: uuid('applicant_id').notNull(),
    rank: integer('rank').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: integer('shift').notNull(),
    raw: doublePrecision('raw').notNull(),
    normalised: doublePrecision('normalised').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    dateOfBirth: text('date_of_birth').notNull(),
    selectedDepartment: text('selected_department'),
  },
  (t) => [primaryKey({ columns: [t.revision, t.applicantId] }), index('merit_rank_idx').on(t.revision, t.rank)],
);

/**
 * Department notifications, one ordered stream per department (seq). Kept
 * until delivered, retried with back-off for days, and also readable as a
 * feed, so a department that was down can catch up.
 */
export const deliveries = pgTable(
  'deliveries',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    id: uuid('id').notNull().unique(),
    departmentId: text('department_id').notNull(),
    revision: integer('revision').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull(), // PENDING | DELIVERED
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    lastError: text('last_error'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    alerted: boolean('alerted').notNull().default(false),
  },
  (t) => [index('deliveries_due_idx').on(t.status, t.nextAttemptAt)],
);
