import { z } from 'zod';

/**
 * Every message on the broker (events and jobs) uses this envelope.
 * `type` + `version` select the data schema. Consumers upcast older versions
 * to the newest shape they know; fields they do not know are dropped, so an
 * old consumer can read a newer, additive shape. See docs/events.md.
 */
export const envelopeSchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  version: z.number().int().positive(),
  occurredAt: z.string(),
  producer: z.string(),
  key: z.string(),
  traceId: z.string(),
  data: z.unknown(),
});

export type EventEnvelope<T = unknown> = Omit<z.infer<typeof envelopeSchema>, 'data'> & { data: T };

const uuid = z.string().uuid();
const shift = z.number().int().min(1).max(3);

// ---------------- application ----------------
export const applicantRegisteredV1 = z.object({
  applicantId: uuid,
  name: z.string(),
  phone: z.string(),
  dateOfBirth: z.string(),
  districtPrefs: z.array(z.number().int()).length(3),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  appliedAt: z.string(),
  feeStatus: z.enum(['UNPAID', 'PAID', 'WAIVED']),
  photoVersion: z.number().int(),
});
export type ApplicantRegisteredV1 = z.infer<typeof applicantRegisteredV1>;

export const photoUpdatedV1 = z.object({ applicantId: uuid, photoVersion: z.number().int(), photoKey: z.string() });
export type PhotoUpdatedV1 = z.infer<typeof photoUpdatedV1>;

export const feePaidV1 = z.object({ applicantId: uuid, feeOrderId: uuid, amountPaise: z.number().int(), phone: z.string() });
export type FeePaidV1 = z.infer<typeof feePaidV1>;

export const feeRefundedV1 = z.object({
  applicantId: uuid,
  feeOrderId: uuid,
  amountPaise: z.number().int(),
  phone: z.string(),
  reason: z.string(),
});
export type FeeRefundedV1 = z.infer<typeof feeRefundedV1>;

// ---------------- allocation ----------------
const seatBase = {
  applicantId: uuid,
  assignmentId: uuid,
  runId: uuid,
  centreId: z.number().int(),
  district: z.number().int(),
  shift,
  seatNo: z.number().int(),
  rollNo: z.string(),
  groundFloor: z.boolean(),
  reason: z.string(),
};
export const seatAssignedV1 = z.object(seatBase);
/** v2 (additive): carries the centre's name and address for admit cards. */
export const seatAssignedV2 = z.object({ ...seatBase, centreName: z.string(), centreAddress: z.string() });
export type SeatAssignedV2 = z.infer<typeof seatAssignedV2>;

export const seatUnallocatedV1 = z.object({ applicantId: uuid, runId: uuid, reason: z.string() });

export const admitCardIssuedV1 = z.object({
  applicantId: uuid,
  cardId: uuid,
  version: z.number().int(),
  rollNo: z.string(),
  centreId: z.number().int(),
  centreName: z.string(),
  shift,
  objectKey: z.string(),
  issuedAt: z.string(),
});
export type AdmitCardIssuedV1 = z.infer<typeof admitCardIssuedV1>;
export const admitCardRevokedV1 = z.object({ applicantId: uuid, cardId: uuid, version: z.number().int(), reason: z.string() });
export type AdmitCardRevokedV1 = z.infer<typeof admitCardRevokedV1>;

// ---------------- scanning ----------------
export const sheetReadyV1 = z.object({
  sheetId: uuid,
  applicantId: uuid,
  rollNo: z.string(),
  shift,
  answers: z.string().length(150), // A-D per question, '-' blank, '*' multiple marks
  imageKey: z.string(),
  sha256: z.string(),
  source: z.enum(['MACHINE', 'MANUAL']),
});
export type SheetReadyV1 = z.infer<typeof sheetReadyV1>;

export const shiftSheetsCompleteV1 = z.object({ shift, sheetCount: z.number().int(), absentCount: z.number().int(), flaggedCount: z.number().int() });
export type ShiftSheetsCompleteV1 = z.infer<typeof shiftSheetsCompleteV1>;

// ---------------- scoring ----------------
export const keyChange = z.object({ q: z.number().int(), before: z.array(z.string()), after: z.array(z.string()), reason: z.string() });
export const answerKeyPublishedV1 = z.object({
  shift,
  version: z.number().int(),
  stage: z.enum(['PROVISIONAL', 'FINAL']),
  answers: z.array(z.array(z.string())).length(150), // [] = dropped
  changes: z.array(keyChange),
});
export type AnswerKeyPublishedV1 = z.infer<typeof answerKeyPublishedV1>;

export const scoreEntry = z.object({
  applicantId: uuid,
  rollNo: z.string(),
  shift,
  sheetId: uuid,
  imageKey: z.string(),
  keyVersion: z.number().int(),
  raw: z.number(),
  correct: z.number().int(),
  wrong: z.number().int(),
  blank: z.number().int(),
  normalised: z.number(),
  explanation: z.array(z.string()),
});
export type ScoreEntry = z.infer<typeof scoreEntry>;
export const scoresBatchV1 = z.object({ normVersion: z.number().int(), part: z.number().int(), parts: z.number().int(), entries: z.array(scoreEntry) });
export type ScoresBatchV1 = z.infer<typeof scoresBatchV1>;
export const scoresFinalisedV1 = z.object({
  normVersion: z.number().int(),
  total: z.number().int(),
  parts: z.number().int(),
  reason: z.string(),
  keyVersions: z.record(z.string(), z.number().int()),
  stats: z.record(z.string(), z.object({ mean: z.number(), sd: z.number(), n: z.number().int() })),
});
export type ScoresFinalisedV1 = z.infer<typeof scoresFinalisedV1>;

// ---------------- results ----------------
export const resultEntry = z.object({
  applicantId: uuid,
  rollNo: z.string(),
  shift,
  raw: z.number(),
  normalised: z.number(),
  correct: z.number().int(),
  wrong: z.number().int(),
  rank: z.number().int(),
  selectedDepartment: z.string().nullable(),
  explanation: z.array(z.string()),
  keyVersion: z.number().int(),
  normVersion: z.number().int(),
  sheetId: uuid,
  /** differs from this candidate's entry in the previous revision */
  changed: z.boolean(),
});
export type ResultEntry = z.infer<typeof resultEntry>;
export const resultBatchV1 = z.object({ revision: z.number().int(), part: z.number().int(), parts: z.number().int(), entries: z.array(resultEntry) });
export type ResultBatchV1 = z.infer<typeof resultBatchV1>;
export const resultScheduledV1 = z.object({
  revision: z.number().int(),
  publishAt: z.string(),
  reason: z.string(),
  total: z.number().int(),
  parts: z.number().int(),
  meritHash: z.string(),
  normVersion: z.number().int(),
});
export type ResultScheduledV1 = z.infer<typeof resultScheduledV1>;

// ---------------- jobs (work queues) ----------------
export const allocationJobV1 = z.object({ runId: uuid });
export const admitCardJobV1 = z.object({ applicantId: uuid, reason: z.string() });
export const sheetReadJobV1 = z.object({ sheetId: uuid });
export const scoringTaskV1 = z.object({ runId: uuid, sheetIds: z.array(uuid) });

export const EVENTS = {
  APPLICANT_REGISTERED: 'applicant.registered',
  PHOTO_UPDATED: 'applicant.photo_updated',
  FEE_PAID: 'fee.paid',
  FEE_REFUNDED: 'fee.refunded',
  SEAT_ASSIGNED: 'seat.assigned',
  SEAT_UNALLOCATED: 'seat.unallocated',
  CARD_ISSUED: 'admitcard.issued',
  CARD_REVOKED: 'admitcard.revoked',
  SHEET_READY: 'sheet.ready',
  SHIFT_SHEETS_COMPLETE: 'shift.sheets_complete',
  KEY_PUBLISHED: 'answerkey.published',
  SCORES_BATCH: 'scores.batch',
  SCORES_FINALISED: 'scores.finalised',
  RESULT_BATCH: 'result.batch',
  RESULT_SCHEDULED: 'result.scheduled',
  // jobs
  JOB_ALLOCATION: 'job.allocation.run',
  JOB_ADMIT_CARD: 'job.admitcard.generate',
  JOB_SHEET_READ: 'job.sheet.read',
  JOB_SCORING: 'job.scoring.score',
} as const;

export const QUEUES = {
  ALLOCATION: 'allocation.jobs',
  ADMIT_CARDS: 'admitcard.jobs',
  SHEET_READ: 'scan.read.jobs',
  SCORING: 'scoring.jobs',
} as const;

export const PRIORITY = { BULK: 1, URGENT: 9 } as const;

type Upcaster = (data: any) => unknown;
interface EventSpec {
  latest: number;
  schema: z.ZodTypeAny;
  /** upcasters[v] turns version v data into version v+1 data */
  upcasters: Record<number, Upcaster>;
}

const registry: Record<string, EventSpec> = {
  [EVENTS.APPLICANT_REGISTERED]: { latest: 1, schema: applicantRegisteredV1, upcasters: {} },
  [EVENTS.PHOTO_UPDATED]: { latest: 1, schema: photoUpdatedV1, upcasters: {} },
  [EVENTS.FEE_PAID]: { latest: 1, schema: feePaidV1, upcasters: {} },
  [EVENTS.FEE_REFUNDED]: { latest: 1, schema: feeRefundedV1, upcasters: {} },
  [EVENTS.SEAT_ASSIGNED]: {
    latest: 2,
    schema: seatAssignedV2,
    // v1 producers did not send the centre name: fill a placeholder the
    // consumer can recognise and look up from its own data if it cares.
    upcasters: { 1: (d) => ({ ...d, centreName: `Centre ${d.centreId}`, centreAddress: '' }) },
  },
  [EVENTS.SEAT_UNALLOCATED]: { latest: 1, schema: seatUnallocatedV1, upcasters: {} },
  [EVENTS.CARD_ISSUED]: { latest: 1, schema: admitCardIssuedV1, upcasters: {} },
  [EVENTS.CARD_REVOKED]: { latest: 1, schema: admitCardRevokedV1, upcasters: {} },
  [EVENTS.SHEET_READY]: { latest: 1, schema: sheetReadyV1, upcasters: {} },
  [EVENTS.SHIFT_SHEETS_COMPLETE]: { latest: 1, schema: shiftSheetsCompleteV1, upcasters: {} },
  [EVENTS.KEY_PUBLISHED]: { latest: 1, schema: answerKeyPublishedV1, upcasters: {} },
  [EVENTS.SCORES_BATCH]: { latest: 1, schema: scoresBatchV1, upcasters: {} },
  [EVENTS.SCORES_FINALISED]: { latest: 1, schema: scoresFinalisedV1, upcasters: {} },
  [EVENTS.RESULT_BATCH]: { latest: 1, schema: resultBatchV1, upcasters: {} },
  [EVENTS.RESULT_SCHEDULED]: { latest: 1, schema: resultScheduledV1, upcasters: {} },
  [EVENTS.JOB_ALLOCATION]: { latest: 1, schema: allocationJobV1, upcasters: {} },
  [EVENTS.JOB_ADMIT_CARD]: { latest: 1, schema: admitCardJobV1, upcasters: {} },
  [EVENTS.JOB_SHEET_READ]: { latest: 1, schema: sheetReadJobV1, upcasters: {} },
  [EVENTS.JOB_SCORING]: { latest: 1, schema: scoringTaskV1, upcasters: {} },
};

/**
 * Parse a raw message into the newest shape of its type this code knows.
 * Throws for malformed messages (they go to the DLQ, not round the retries).
 * A version newer than ours is accepted when the fields we need are present.
 */
export function decodeEvent<T>(raw: unknown): EventEnvelope<T> {
  const env = envelopeSchema.parse(raw);
  const spec = registry[env.type];
  if (!spec) return env as EventEnvelope<T>;
  let data = env.data;
  for (let v = env.version; v < spec.latest; v++) {
    const up = spec.upcasters[v];
    if (!up) throw new Error(`No upcaster for ${env.type} v${v}`);
    data = up(data);
  }
  return { ...env, data: spec.schema.parse(data) as T };
}

export function latestVersion(type: string): number {
  return registry[type]?.latest ?? 1;
}

/** For the event-versioning scenario: decode with an older schema, as an old consumer would. */
export function decodeAsVersion(raw: unknown, version: number): unknown {
  const env = envelopeSchema.parse(raw);
  if (env.type === EVENTS.SEAT_ASSIGNED && version === 1) return seatAssignedV1.parse(env.data);
  throw new Error('unsupported');
}
