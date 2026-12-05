import { sql } from 'drizzle-orm';
import { bigserial, boolean, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { outbox, inbox } from '../../packages/core/schema';

export const applicants = pgTable('applicants', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone').notNull(),
  dateOfBirth: text('date_of_birth').notNull(),
  districtPrefs: jsonb('district_prefs').$type<number[]>().notNull().default([1, 2, 3]),
  needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
  needsScribe: boolean('needs_scribe').notNull().default(false),
  photoVersion: integer('photo_version').notNull().default(1),
  feeWaived: boolean('fee_waived').notNull().default(false),
  // UNPAID -> PAID, or WAIVED from the start
  feeStatus: text('fee_status').notNull().default('UNPAID'),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
});

/**
 * One row per attempt to collect money through the gateway: the exam fee,
 * or the fee for one answer-key objection. Our order id is the gateway's
 * merchant order id, so a retried create can never open a second charge.
 *
 * Invariant #1 is enforced by the database, not only by code:
 *   - at most one exam-fee order per applicant that is CREATED, PENDING or PAID
 *   - at most one PAID exam-fee order per applicant
 *   - the same two rules per objection
 */
export const feeOrders = pgTable(
  'fee_orders',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id')
      .notNull()
      .references(() => applicants.id),
    purpose: text('purpose').notNull().default('EXAM_FEE'), // EXAM_FEE | OBJECTION
    objectionId: uuid('objection_id'),
    amountPaise: integer('amount_paise').notNull(),
    gatewayOrderId: text('gateway_order_id').unique(),
    // CREATED -> PENDING -> PAID | FAILED ; PAID money that must go back
    // (duplicate payment, upheld objection) -> REFUND_PENDING -> REFUNDED
    status: text('status').notNull(),
    refundReason: text('refund_reason'),
    // trace of the request that opened the order; background work on the
    // order (reconciler, refunds) continues the same trace
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('fee_orders_one_active').on(t.applicantId).where(sql`purpose = 'EXAM_FEE' AND status IN ('CREATED','PENDING','PAID')`),
    uniqueIndex('fee_orders_one_paid').on(t.applicantId).where(sql`purpose = 'EXAM_FEE' AND status = 'PAID'`),
    uniqueIndex('objection_orders_one_active').on(t.objectionId).where(sql`purpose = 'OBJECTION' AND status IN ('CREATED','PENDING','PAID')`),
  ],
);

/** Answer-key objection: Rs 100 per question, refunded if upheld. */
export const objections = pgTable(
  'objections',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id')
      .notNull()
      .references(() => applicants.id),
    shift: integer('shift').notNull(),
    questionNo: integer('question_no').notNull(),
    claim: text('claim').notNull(),
    // AWAITING_PAYMENT -> FILED -> UPHELD | REJECTED
    status: text('status').notNull(),
    decidedKeyVersion: integer('decided_key_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex('objection_once_per_question').on(t.applicantId, t.shift, t.questionNo)],
);

/** What this service knows about answer keys (from answerkey.published). */
export const keyStages = pgTable('key_stages', {
  shift: integer('shift').primaryKey(),
  stage: text('stage').notNull(), // PROVISIONAL | FINAL
  version: integer('version').notNull(),
  provisional: jsonb('provisional').$type<string[][]>(),
});

/** Audit trail of every callback we received, valid or not. */
export const gatewayCallbacks = pgTable('gateway_callbacks', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  merchantOrderId: text('merchant_order_id'),
  signatureValid: boolean('signature_valid').notNull(),
  payload: jsonb('payload').notNull(),
  outcome: text('outcome'),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});
