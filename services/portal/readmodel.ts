import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import {
  EVENTS,
  type AdmitCardIssuedV1,
  type AdmitCardRevokedV1,
  type ApplicantRegisteredV1,
  type EventEnvelope,
  type ResultBatchV1,
  type ResultScheduledV1,
  type SeatAssignedV2,
} from '../../packages/core/events';

/**
 * The portal's read model lives only in Redis and is built only from events.
 * Every handler is idempotent and tolerates reordering (version checks,
 * "INVALID is final"), so the same history can be replayed at any time.
 *
 * Keys (prefix rm:):
 *   cand:<id>            hash  profile, seat, current card
 *   card:<cardId>        hash  QR check: status VALID/INVALID + non-personal fields
 *   seated / issued      sets  admit-card release progress
 *   rev:<n>              hash  publishAt, reason, total, parts
 *   rev:<n>:parts        set   parts received
 *   rev:<n>:r:<id>       str   the candidate's result entry (JSON)
 *   revs                 zset  revision numbers
 */
export const P = 'rm:';
export const dobHash = (dob: string) => createHash('sha256').update(`dob:${dob}`).digest('hex');

export const HANDLED = [
  EVENTS.APPLICANT_REGISTERED,
  EVENTS.SEAT_ASSIGNED,
  EVENTS.SEAT_UNALLOCATED,
  EVENTS.CARD_ISSUED,
  EVENTS.CARD_REVOKED,
  EVENTS.RESULT_BATCH,
  EVENTS.RESULT_SCHEDULED,
];

const SET_IF_NEWER = `
local cur = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '-1')
if tonumber(ARGV[2]) >= cur then
  for i = 3, #ARGV, 2 do redis.call('HSET', KEYS[1], ARGV[i], ARGV[i+1]) end
  return 1
end
return 0`;

export async function applyEvent(redis: Redis, ev: EventEnvelope): Promise<void> {
  switch (ev.type) {
    case EVENTS.APPLICANT_REGISTERED: {
      const d = ev.data as ApplicantRegisteredV1;
      await redis.hset(`${P}cand:${d.applicantId}`, {
        name: d.name,
        dob: dobHash(d.dateOfBirth),
        phoneMasked: `******${d.phone.slice(-4)}`,
        feeStatus: d.feeStatus,
      });
      return;
    }
    case EVENTS.SEAT_ASSIGNED: {
      const d = ev.data as SeatAssignedV2;
      // seat events of one candidate are ordered by assignment time; use the
      // event time as a version so an older seat never overwrites a newer one
      const v = String(Date.parse(ev.occurredAt));
      await redis.eval(SET_IF_NEWER, 1, `${P}cand:${d.applicantId}`, 'seatVer', v, 'seatVer', v, 'seatStatus', 'ASSIGNED', 'rollNo', d.rollNo, 'centre', d.centreName, 'shift', String(d.shift));
      await redis.sadd(`${P}seated`, d.applicantId);
      return;
    }
    case EVENTS.SEAT_UNALLOCATED: {
      const d = ev.data as { applicantId: string };
      await redis.hset(`${P}cand:${d.applicantId}`, { seatStatus: 'UNALLOCATED' });
      return;
    }
    case EVENTS.CARD_ISSUED: {
      const d = ev.data as AdmitCardIssuedV1;
      const key = `${P}card:${d.cardId}`;
      // INVALID is final: an issue event replayed after the revoke cannot revive a card
      await redis.hsetnx(key, 'status', 'VALID');
      await redis.hset(key, { rollNo: d.rollNo, centre: d.centreName, shift: String(d.shift), version: String(d.version) });
      await redis.eval(SET_IF_NEWER, 1, `${P}cand:${d.applicantId}`, 'cardVersion', String(d.version), 'cardVersion', String(d.version), 'cardId', d.cardId, 'cardKey', d.objectKey, 'cardRoll', d.rollNo);
      await redis.sadd(`${P}issued`, d.applicantId);
      return;
    }
    case EVENTS.CARD_REVOKED: {
      const d = ev.data as AdmitCardRevokedV1;
      await redis.hset(`${P}card:${d.cardId}`, { status: 'INVALID', reason: d.reason, version: String(d.version) });
      return;
    }
    case EVENTS.RESULT_BATCH: {
      const d = ev.data as ResultBatchV1;
      const pipe = redis.pipeline();
      for (const e of d.entries) pipe.set(`${P}rev:${d.revision}:r:${e.applicantId}`, JSON.stringify(e));
      pipe.sadd(`${P}rev:${d.revision}:parts`, String(d.part));
      pipe.zadd(`${P}revs`, d.revision, String(d.revision));
      await pipe.exec();
      return;
    }
    case EVENTS.RESULT_SCHEDULED: {
      const d = ev.data as ResultScheduledV1;
      await redis.hset(`${P}rev:${d.revision}`, { publishAt: d.publishAt, reason: d.reason, total: String(d.total), parts: String(d.parts), meritHash: d.meritHash });
      await redis.zadd(`${P}revs`, d.revision, String(d.revision));
      return;
    }
  }
}

export interface RevMeta {
  revision: number;
  publishAt: Date;
  reason: string;
  complete: boolean;
}

let metaCache: { at: number; metas: RevMeta[] } | null = null;

/** All loaded revisions' metadata, cached in-process for up to 1 s (hot path). */
async function revisionMetas(redis: Redis): Promise<RevMeta[]> {
  if (metaCache && Date.now() - metaCache.at < 1000) return metaCache.metas;
  const revs = (await redis.zrange(`${P}revs`, 0, -1)).map(Number);
  const metas: RevMeta[] = [];
  for (const r of revs) {
    const m = await redis.hgetall(`${P}rev:${r}`);
    if (!m.publishAt) continue;
    const parts = await redis.scard(`${P}rev:${r}:parts`);
    metas.push({ revision: r, publishAt: new Date(m.publishAt), reason: m.reason, complete: parts >= Number(m.parts) });
  }
  metaCache = { at: Date.now(), metas };
  return metas;
}

export function clearMetaCache() {
  metaCache = null;
}

/**
 * Revisions visible at `now`: scheduled time reached and every part loaded.
 * `now` is read fresh on every request, so the cache can delay a revision's
 * appearance by at most a second after it is loaded, never show it early.
 */
export async function visibleRevisions(redis: Redis, now: Date): Promise<RevMeta[]> {
  return (await revisionMetas(redis)).filter((m) => m.complete && m.publishAt <= now);
}
