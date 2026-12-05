import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { outbox, inbox } from '../../packages/core/schema';

/** Local copy of what allocation needs about an applicant (from events). */
export const candidates = pgTable(
  'candidates',
  {
    applicantId: uuid('applicant_id').primaryKey(),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    districtPrefs: jsonb('district_prefs').$type<number[]>().notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull(),
    needsScribe: boolean('needs_scribe').notNull(),
    appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'date' }).notNull(),
    eligible: boolean('eligible').notNull().default(false),
    eligibleSince: timestamp('eligible_since', { withTimezone: true }),
    photoVersion: integer('photo_version').notNull().default(1),
  },
  (t) => [index('candidates_eligible_idx').on(t.eligible)],
);

export const centres = pgTable('centres', {
  id: integer('id').primaryKey(),
  district: integer('district').notNull(),
  name: text('name').notNull(),
  address: text('address').notNull(),
  seats: integer('seats').notNull(),
  groundFloorSeats: integer('ground_floor_seats').notNull(),
  status: text('status').notNull().default('ACTIVE'), // ACTIVE | CANCELLED
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
});

export const allocationRuns = pgTable('allocation_runs', {
  id: uuid('id').primaryKey(),
  kind: text('kind').notNull(), // FULL | INCREMENTAL | CANCELLATION
  centreId: integer('centre_id'),
  status: text('status').notNull(), // QUEUED | RUNNING | DONE | FAILED
  cutoff: timestamp('cutoff', { withTimezone: true }).notNull(),
  centresSnapshot: jsonb('centres_snapshot'),
  inputHash: text('input_hash'),
  outputHash: text('output_hash'),
  allocated: integer('allocated'),
  unallocated: integer('unallocated'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  error: text('error'),
});

/**
 * Invariants 2 and 3 as constraints:
 *  - a seat number exists only up to the centre's capacity (CHECK), and
 *    one active candidate per (centre, shift, seat) (UNIQUE) => never overfilled
 *  - one active seat per candidate (UNIQUE)
 *  - a candidate who needs the ground floor sits in a ground-floor seat (CHECK)
 */
export const seatAssignments = pgTable(
  'seat_assignments',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    runId: uuid('run_id').notNull(),
    centreId: integer('centre_id').notNull(),
    district: integer('district').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    capacity: integer('capacity').notNull(),
    groundFloorCapacity: integer('ground_floor_capacity').notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull(),
    rollNo: text('roll_no').notNull(),
    status: text('status').notNull(), // ACTIVE | SUPERSEDED
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('seat_one_candidate').on(t.centreId, t.shift, t.seatNo).where(sql`status = 'ACTIVE'`),
    uniqueIndex('candidate_one_seat').on(t.applicantId).where(sql`status = 'ACTIVE'`),
    index('seat_assignments_applicant_idx').on(t.applicantId),
    index('seat_assignments_centre_idx').on(t.centreId, t.status),
    check('seat_within_capacity', sql`${t.seatNo} >= 1 AND ${t.seatNo} <= ${t.capacity}`),
    check('ground_floor_when_needed', sql`NOT ${t.needsGroundFloor} OR ${t.seatNo} <= ${t.groundFloorCapacity}`),
    check('shift_valid', sql`${t.shift} BETWEEN 1 AND 3`),
  ],
);

export const unallocated = pgTable('unallocated', {
  applicantId: uuid('applicant_id').primaryKey(),
  runId: uuid('run_id').notNull(),
  reason: text('reason').notNull(),
});

/**
 * Admit cards. One ISSUED card per candidate (UNIQUE); every replacement is
 * a new version and the old one is REVOKED, never deleted.
 */
export const admitCards = pgTable(
  'admit_cards',
  {
    id: uuid('id').primaryKey(),
    applicantId: uuid('applicant_id').notNull(),
    version: integer('version').notNull(),
    assignmentId: uuid('assignment_id').notNull(),
    photoVersion: integer('photo_version').notNull(),
    rollNo: text('roll_no').notNull(),
    centreId: integer('centre_id').notNull(),
    shift: integer('shift').notNull(),
    objectKey: text('object_key').notNull(),
    status: text('status').notNull(), // ISSUED | REVOKED
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: text('revoke_reason'),
  },
  (t) => [
    uniqueIndex('card_version_unique').on(t.applicantId, t.version),
    uniqueIndex('card_one_issued').on(t.applicantId).where(sql`status = 'ISSUED'`),
  ],
);

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
});
