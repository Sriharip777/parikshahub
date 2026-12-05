import { createHash } from 'node:crypto';

/**
 * Seat allocation as a pure function: same input, same output, always.
 * No clocks, no randomness, no iteration over unordered maps.
 *
 * Rules (docs/solution.md, ADR-005):
 *  1. Candidates who need a ground-floor seat are placed first, so the
 *     limited ground-floor seats are not used up by others.
 *  2. Within each group: earlier application time first, then applicant id.
 *  3. Districts are tried in the candidate's preference order.
 *  4. Inside a district the slot (centre x shift) with the most free seats of
 *     the needed kind wins; ties go to the lower shift, then lower centre id.
 *     This spreads load instead of filling centre 1 first.
 *  5. Ground-floor seats are numbered 1..G, upper seats G+1..S. Candidates
 *     who do not need the ground floor take upper seats first.
 *  6. No seat in any preferred district: unallocated, reported for a decision.
 */

export const SHIFTS = [1, 2, 3] as const;

export interface CentreIn {
  id: number;
  district: number;
  seats: number; // per shift
  groundFloorSeats: number;
  active: boolean;
}

export interface CandidateIn {
  applicantId: string;
  districtPrefs: number[];
  needsGroundFloor: boolean;
  appliedAt: number; // epoch ms
}

export interface Assignment {
  applicantId: string;
  centreId: number;
  district: number;
  shift: number;
  seatNo: number;
  groundFloor: boolean;
}

export interface Occupied {
  centreId: number;
  shift: number;
  seatNo: number;
}

interface Slot {
  centreId: number;
  district: number;
  shift: number;
  groundCap: number;
  freeGround: number[]; // descending, so pop() returns the lowest seat
  freeUpper: number[];
}

export interface PlaceOptions {
  /** try this district before the candidate's own preferences */
  firstDistrict?: Map<string, number>;
  /** try to keep this shift before any other */
  preferShift?: Map<string, number>;
}

export function compareCandidates(a: CandidateIn, b: CandidateIn): number {
  if (a.needsGroundFloor !== b.needsGroundFloor) return a.needsGroundFloor ? -1 : 1;
  if (a.appliedAt !== b.appliedAt) return a.appliedAt - b.appliedAt;
  return a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0;
}

function buildSlots(centres: CentreIn[], occupied: Occupied[]): Map<number, Slot[]> {
  const taken = new Set(occupied.map((o) => `${o.centreId}:${o.shift}:${o.seatNo}`));
  const byDistrict = new Map<number, Slot[]>();
  const sorted = [...centres].filter((c) => c.active).sort((a, b) => a.id - b.id);
  for (const shift of SHIFTS) {
    for (const c of sorted) {
      const freeGround: number[] = [];
      const freeUpper: number[] = [];
      for (let s = c.seats; s >= 1; s--) {
        if (taken.has(`${c.id}:${shift}:${s}`)) continue;
        (s <= c.groundFloorSeats ? freeGround : freeUpper).push(s);
      }
      const slot: Slot = { centreId: c.id, district: c.district, shift, groundCap: c.groundFloorSeats, freeGround, freeUpper };
      const list = byDistrict.get(c.district) ?? [];
      list.push(slot);
      byDistrict.set(c.district, list);
    }
  }
  for (const list of byDistrict.values()) list.sort((a, b) => a.shift - b.shift || a.centreId - b.centreId);
  return byDistrict;
}

function pickSlot(slots: Slot[], needsGround: boolean, shift?: number): Slot | undefined {
  let best: Slot | undefined;
  let bestScore = 0;
  for (const s of slots) {
    if (shift !== undefined && s.shift !== shift) continue;
    // score: free seats of the kind this candidate will take
    const score = needsGround ? s.freeGround.length : s.freeUpper.length > 0 ? s.freeUpper.length + 1_000_000 : s.freeGround.length;
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return best;
}

export interface PlaceResult {
  assignments: Assignment[];
  unallocated: string[];
}

/** Place candidates into the free seats left by `occupied`. */
export function place(centres: CentreIn[], occupied: Occupied[], candidates: CandidateIn[], opts: PlaceOptions = {}): PlaceResult {
  const byDistrict = buildSlots(centres, occupied);
  const ordered = [...candidates].sort(compareCandidates);
  const assignments: Assignment[] = [];
  const unallocated: string[] = [];

  for (const c of ordered) {
    const districts: number[] = [];
    const first = opts.firstDistrict?.get(c.applicantId);
    if (first !== undefined) districts.push(first);
    for (const d of c.districtPrefs) if (!districts.includes(d)) districts.push(d);
    const shift = opts.preferShift?.get(c.applicantId);
    const passes: (number | undefined)[] = shift !== undefined ? [shift, undefined] : [undefined];

    let chosen: Slot | undefined;
    for (const p of passes) {
      for (const d of districts) {
        chosen = pickSlot(byDistrict.get(d) ?? [], c.needsGroundFloor, p);
        if (chosen) break;
      }
      if (chosen) break;
    }
    if (!chosen) {
      unallocated.push(c.applicantId);
      continue;
    }
    const seatNo = !c.needsGroundFloor && chosen.freeUpper.length ? chosen.freeUpper.pop()! : chosen.freeGround.pop()!;
    assignments.push({
      applicantId: c.applicantId,
      centreId: chosen.centreId,
      district: chosen.district,
      shift: chosen.shift,
      seatNo,
      groundFloor: seatNo <= chosen.groundCap,
    });
  }
  return { assignments, unallocated };
}

export function rollNo(a: { shift: number; centreId: number; seatNo: number }): string {
  return `${a.shift}${String(a.centreId).padStart(3, '0')}${String(a.seatNo).padStart(4, '0')}`;
}

/** Hash of an allocation's outcome, independent of row order. */
export function outcomeHash(r: PlaceResult): string {
  const h = createHash('sha256');
  const lines = r.assignments.map((a) => `${a.applicantId}:${a.centreId}:${a.shift}:${a.seatNo}`).sort();
  for (const l of lines) h.update(l + '\n');
  for (const u of [...r.unallocated].sort()) h.update(`U:${u}\n`);
  return h.digest('hex');
}

export function inputHash(centres: CentreIn[], candidates: CandidateIn[]): string {
  const h = createHash('sha256');
  for (const c of [...centres].sort((a, b) => a.id - b.id)) h.update(`C:${c.id}:${c.district}:${c.seats}:${c.groundFloorSeats}:${c.active}\n`);
  for (const c of [...candidates].sort(compareCandidates))
    h.update(`A:${c.applicantId}:${c.districtPrefs.join(',')}:${c.needsGroundFloor}:${c.appliedAt}\n`);
  return h.digest('hex');
}

/** Deterministic demo centres: seats 200..1200, 10-20% on the ground floor. */
export function generateCentres(districts: number, perDistrict: number, seatScale: number, seed = 1): CentreIn[] {
  const out: CentreIn[] = [];
  let id = 1;
  for (let d = 1; d <= districts; d++) {
    for (let k = 0; k < perDistrict; k++) {
      const h = createHash('sha256').update(`centre:${seed}:${d}:${k}`).digest();
      const base = 200 + (h.readUInt16BE(0) % 1001); // 200..1200
      const seats = Math.max(4, Math.round(base * seatScale));
      const ground = Math.max(1, Math.round(seats * (0.1 + (h[2] % 11) / 100)));
      out.push({ id: id++, district: d, seats, groundFloorSeats: ground, active: true });
    }
  }
  return out;
}
