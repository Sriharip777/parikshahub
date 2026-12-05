import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../../packages/core/db';
import { EVENTS, type AdmitCardIssuedV1, type AdmitCardRevokedV1 } from '../../packages/core/events';
import { logger } from '../../packages/core/logger';
import { enqueueEvent } from '../../packages/core/outbox';
import type { ObjectStore } from '../../packages/core/s3';
import { renderAdmitCardPdf } from './pdf';
import { admitCards, candidates, centres, seatAssignments } from './schema';

const SHIFT_TIMES: Record<number, string> = {
  1: 'Day 1, 09:30 - 12:00',
  2: 'Day 1, 14:30 - 17:00',
  3: 'Day 2, 09:30 - 12:00',
};

/**
 * Bring one candidate's admit card in line with their current seat and photo.
 * Idempotent: a card that already matches is left alone, so a job delivered
 * twice (or replayed after a crash) produces no duplicate and no gap.
 */
export async function reconcileCard(db: Db, store: ObjectStore, verifyBaseUrl: string, applicantId: string, now: Date): Promise<string> {
  // Read outside the transaction to build the PDF; re-checked under lock below.
  const [cand] = await db.select().from(candidates).where(eq(candidates.applicantId, applicantId));
  if (!cand) return 'unknown-candidate';
  const [seat] = await db
    .select()
    .from(seatAssignments)
    .where(and(eq(seatAssignments.applicantId, applicantId), eq(seatAssignments.status, 'ACTIVE')));
  const [current] = await db
    .select()
    .from(admitCards)
    .where(and(eq(admitCards.applicantId, applicantId), eq(admitCards.status, 'ISSUED')));

  if (!seat) {
    if (!current) return 'no-seat';
    await db.transaction(async (tx) => {
      const [c] = await tx.select().from(admitCards).where(eq(admitCards.id, current.id)).for('update');
      if (c.status !== 'ISSUED') return;
      await tx.update(admitCards).set({ status: 'REVOKED', revokedAt: now, revokeReason: 'SEAT_WITHDRAWN' }).where(eq(admitCards.id, c.id));
      const data: AdmitCardRevokedV1 = { applicantId, cardId: c.id, version: c.version, reason: 'SEAT_WITHDRAWN' };
      await enqueueEvent(tx, { type: EVENTS.CARD_REVOKED, key: applicantId, data });
    });
    return 'revoked';
  }
  if (current && current.assignmentId === seat.id && current.photoVersion === cand.photoVersion) return 'up-to-date';

  const [centre] = await db.select().from(centres).where(eq(centres.id, seat.centreId));
  const [last] = await db.select().from(admitCards).where(eq(admitCards.applicantId, applicantId)).orderBy(desc(admitCards.version)).limit(1);
  const version = (last?.version ?? 0) + 1;
  const cardId = randomUUID();
  const objectKey = `admit-cards/${applicantId}/v${version}-${cardId}.pdf`;
  const pdf = renderAdmitCardPdf({
    title: 'ParikshaHub - Admit Card',
    lines: [
      ['Candidate', cand.name],
      ['Roll number', seat.rollNo],
      ['Centre', centre.name],
      ['Address', centre.address],
      ['Shift', `${seat.shift} (${SHIFT_TIMES[seat.shift]})`],
      ['Seat', `${seat.seatNo}${seat.seatNo <= seat.groundFloorCapacity ? ' (ground floor)' : ''}`],
      ['Scribe', cand.needsScribe ? 'Allowed' : 'No'],
      ['Card version', String(version)],
    ],
    qrText: `${verifyBaseUrl}/verify/card/${cardId}`,
    footer: 'Scan the QR code to check this card is valid. Replaced cards show as INVALID.',
    photoLabel: `Photo v${cand.photoVersion}`,
  });
  // Upload first: if we crash after this, the object is an unreferenced
  // orphan (harmless); the card row is only committed with its object present.
  await store.put(objectKey, pdf, 'application/pdf');

  return db.transaction(async (tx) => {
    const [lockedCand] = await tx.select().from(candidates).where(eq(candidates.applicantId, applicantId)).for('update');
    const [seatNow] = await tx
      .select()
      .from(seatAssignments)
      .where(and(eq(seatAssignments.applicantId, applicantId), eq(seatAssignments.status, 'ACTIVE')));
    if (!seatNow || seatNow.id !== seat.id || lockedCand.photoVersion !== cand.photoVersion) {
      throw new Error('candidate changed while generating card; retrying'); // job retried with fresh data
    }
    const [issued] = await tx
      .select()
      .from(admitCards)
      .where(and(eq(admitCards.applicantId, applicantId), eq(admitCards.status, 'ISSUED')))
      .for('update');
    if (issued && issued.assignmentId === seat.id && issued.photoVersion === cand.photoVersion) return 'up-to-date';
    if (issued) {
      const reason = issued.assignmentId !== seat.id ? 'SEAT_CHANGED' : 'PHOTO_CHANGED';
      await tx.update(admitCards).set({ status: 'REVOKED', revokedAt: now, revokeReason: reason }).where(eq(admitCards.id, issued.id));
      const data: AdmitCardRevokedV1 = { applicantId, cardId: issued.id, version: issued.version, reason };
      await enqueueEvent(tx, { type: EVENTS.CARD_REVOKED, key: applicantId, data });
    }
    await tx.insert(admitCards).values({
      id: cardId,
      applicantId,
      version,
      assignmentId: seat.id,
      photoVersion: cand.photoVersion,
      rollNo: seat.rollNo,
      centreId: seat.centreId,
      shift: seat.shift,
      objectKey,
      status: 'ISSUED',
      issuedAt: now,
    });
    const data: AdmitCardIssuedV1 = {
      applicantId,
      cardId,
      version,
      rollNo: seat.rollNo,
      centreId: seat.centreId,
      centreName: centre.name,
      shift: seat.shift as 1 | 2 | 3,
      objectKey,
      issuedAt: now.toISOString(),
    };
    await enqueueEvent(tx, { type: EVENTS.CARD_ISSUED, key: applicantId, data });
    logger.debug({ applicantId, version }, 'admit card issued');
    return issued ? 'reissued' : 'issued';
  });
}
