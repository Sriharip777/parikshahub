import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { Db, Tx } from '../../packages/core/db';
import { EVENTS, PRIORITY, QUEUES } from '../../packages/core/events';
import { logger } from '../../packages/core/logger';
import { enqueueMany, type OutboxMessage } from '../../packages/core/outbox';
import { inputHash, outcomeHash, place, rollNo, type CandidateIn, type CentreIn, type PlaceResult } from './algorithm';
import { allocationRuns, candidates, centres, seatAssignments, settings, unallocated } from './schema';

const ALLOCATION_LOCK = 724_100;

type Run = typeof allocationRuns.$inferSelect;
type CentreRow = typeof centres.$inferSelect;

export function toCentreIn(c: CentreRow): CentreIn {
  return { id: c.id, district: c.district, seats: c.seats, groundFloorSeats: c.groundFloorSeats, active: c.status === 'ACTIVE' };
}

export async function eligibleCandidates(db: Db | Tx, cutoff: Date): Promise<CandidateIn[]> {
  const rows = await db
    .select({ id: candidates.applicantId, prefs: candidates.districtPrefs, ground: candidates.needsGroundFloor, at: candidates.appliedAt })
    .from(candidates)
    .where(and(eq(candidates.eligible, true), lte(candidates.eligibleSince, cutoff)));
  return rows.map((r) => ({ applicantId: r.id, districtPrefs: r.prefs, needsGroundFloor: r.ground, appliedAt: r.at.getTime() }));
}

/** Recompute a FULL run from its recorded inputs, without writing anything. */
export async function recomputeFull(db: Db, run: Run): Promise<{ inputHash: string; outputHash: string; result: PlaceResult }> {
  const cs = run.centresSnapshot as CentreIn[];
  const cands = await eligibleCandidates(db, run.cutoff);
  const result = place(cs, [], cands);
  return { inputHash: inputHash(cs, cands), outputHash: outcomeHash(result), result };
}

export async function isReleased(db: Db | Tx): Promise<boolean> {
  const [s] = await db.select().from(settings).where(eq(settings.key, 'cards_released'));
  return s?.value === true;
}

/**
 * Executes a run inside ONE transaction: either every seat of the run is
 * written together with its events, or nothing is. A worker killed midway
 * leaves no partial allocation; the redelivered job simply runs again.
 */
export async function executeRun(db: Db, runId: string, now: Date, seatEventVersion: number): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${ALLOCATION_LOCK})`); // one run at a time
    const [run] = await tx.select().from(allocationRuns).where(eq(allocationRuns.id, runId)).for('update');
    if (!run || run.status === 'DONE') return;

    const centreRows = await tx.select().from(centres);
    const centreById = new Map(centreRows.map((c) => [c.id, c]));
    const active = await tx.select().from(seatAssignments).where(eq(seatAssignments.status, 'ACTIVE'));
    const released = await isReleased(tx);

    let result: PlaceResult;
    let reason: string;
    let toSupersede: typeof active = [];
    let inHash: string | null = null;

    if (run.kind === 'FULL') {
      if (active.length > 0) throw new Error('a FULL allocation already exists; use INCREMENTAL');
      const cs = run.centresSnapshot as CentreIn[];
      const cands = await eligibleCandidates(tx, run.cutoff);
      result = place(cs, [], cands);
      inHash = inputHash(cs, cands);
      reason = 'INITIAL_ALLOCATION';
    } else if (run.kind === 'INCREMENTAL') {
      const placed = new Set(active.map((a) => a.applicantId));
      const already = new Set((await tx.select({ id: unallocated.applicantId }).from(unallocated)).map((r) => r.id));
      const cands = (await eligibleCandidates(tx, run.cutoff)).filter((c) => !placed.has(c.applicantId) && !already.has(c.applicantId));
      result = place(centreRows.map(toCentreIn), active, cands);
      reason = 'LATE_ELIGIBLE';
    } else {
      // CANCELLATION: move only the people at the cancelled centre.
      const centre = centreById.get(run.centreId!)!;
      toSupersede = active.filter((a) => a.centreId === centre.id);
      const affectedIds = toSupersede.map((a) => a.applicantId);
      const candRows = affectedIds.length ? await tx.select().from(candidates).where(inArray(candidates.applicantId, affectedIds)) : [];
      const cands: CandidateIn[] = candRows.map((r) => ({
        applicantId: r.applicantId,
        districtPrefs: r.districtPrefs,
        needsGroundFloor: r.needsGroundFloor,
        appliedAt: r.appliedAt.getTime(),
      }));
      const others = active.filter((a) => a.centreId !== centre.id);
      result = place(centreRows.map(toCentreIn), others, cands, {
        firstDistrict: new Map(toSupersede.map((a) => [a.applicantId, centre.district])),
        preferShift: new Map(toSupersede.map((a) => [a.applicantId, a.shift])),
      });
      reason = 'CENTRE_CANCELLED';
      if (toSupersede.length) {
        await tx
          .update(seatAssignments)
          .set({ status: 'SUPERSEDED', supersededAt: now })
          .where(inArray(seatAssignments.id, toSupersede.map((a) => a.id)));
      }
    }

    const candRows = result.assignments.length
      ? await tx
          .select({ id: candidates.applicantId, ground: candidates.needsGroundFloor })
          .from(candidates)
          .where(inArray(candidates.applicantId, result.assignments.map((a) => a.applicantId)))
      : [];
    const needsGround = new Map(candRows.map((c) => [c.id, c.ground]));

    const rows = result.assignments.map((a) => {
      const c = centreById.get(a.centreId)!;
      return {
        id: randomUUID(),
        applicantId: a.applicantId,
        runId: run.id,
        centreId: a.centreId,
        district: a.district,
        shift: a.shift,
        seatNo: a.seatNo,
        capacity: c.seats,
        groundFloorCapacity: c.groundFloorSeats,
        needsGroundFloor: needsGround.get(a.applicantId) ?? false,
        rollNo: rollNo(a),
        status: 'ACTIVE',
        reason,
        createdAt: now,
      };
    });
    for (let i = 0; i < rows.length; i += 2000) await tx.insert(seatAssignments).values(rows.slice(i, i + 2000));
    if (result.unallocated.length) {
      await tx
        .insert(unallocated)
        .values(result.unallocated.map((id) => ({ applicantId: id, runId: run.id, reason: 'NO_SEAT_IN_PREFERRED_DISTRICTS' })))
        .onConflictDoNothing();
    }

    const msgs: OutboxMessage[] = rows.map((r) => {
      const c = centreById.get(r.centreId)!;
      const v1 = {
        applicantId: r.applicantId,
        assignmentId: r.id,
        runId: run.id,
        centreId: r.centreId,
        district: r.district,
        shift: r.shift,
        seatNo: r.seatNo,
        rollNo: r.rollNo,
        groundFloor: r.seatNo <= r.groundFloorCapacity,
        reason,
      };
      const data = seatEventVersion >= 2 ? { ...v1, centreName: c.name, centreAddress: c.address } : v1;
      return { type: EVENTS.SEAT_ASSIGNED, key: r.applicantId, data, version: seatEventVersion };
    });
    for (const id of result.unallocated) {
      msgs.push({ type: EVENTS.SEAT_UNALLOCATED, key: id, data: { applicantId: id, runId: run.id, reason: 'NO_SEAT_IN_PREFERRED_DISTRICTS' } });
    }
    // Cards already released? Moved candidates get new cards urgently.
    if (released && run.kind !== 'FULL') {
      const ids = new Set([...rows.map((r) => r.applicantId), ...toSupersede.map((a) => a.applicantId)]);
      for (const id of [...ids].sort()) {
        msgs.push({ type: EVENTS.JOB_ADMIT_CARD, key: id, data: { applicantId: id, reason }, queue: QUEUES.ADMIT_CARDS, priority: PRIORITY.URGENT });
      }
    }
    await enqueueMany(tx, msgs);

    await tx
      .update(allocationRuns)
      .set({
        status: 'DONE',
        inputHash: inHash,
        outputHash: outcomeHash(result),
        allocated: result.assignments.length,
        unallocated: result.unallocated.length,
        completedAt: now,
      })
      .where(eq(allocationRuns.id, run.id));
    logger.info({ runId: run.id, kind: run.kind, allocated: rows.length, unallocated: result.unallocated.length }, 'allocation run done');
  });
}

export async function pendingRuns(db: Db): Promise<Run[]> {
  return db.select().from(allocationRuns).where(and(inArray(allocationRuns.status, ['QUEUED', 'RUNNING']), isNull(allocationRuns.completedAt)));
}
