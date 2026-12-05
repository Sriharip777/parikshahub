import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { generateCentres, outcomeHash, place, type Assignment, type CandidateIn, type CentreIn } from '../../services/allocation/algorithm';

/**
 * Invariants 2 and 3 (plus accessibility) under random sequences of actions:
 * initial allocation, late candidates, centre cancellations, in any order.
 * The checks run after every action, not only at the end.
 */

const candidateArb = (districts: number) =>
  fc.record({
    applicantId: fc.uuid(),
    districtPrefs: fc.shuffledSubarray(
      Array.from({ length: districts }, (_, i) => i + 1),
      { minLength: 3, maxLength: 3 },
    ),
    needsGroundFloor: fc.constantFrom(false, false, false, true), // ~25%: stresses ground-floor seats
    appliedAt: fc.integer({ min: 0, max: 10_000 }),
  });

type Action = { kind: 'late'; cands: CandidateIn[] } | { kind: 'cancel'; centreIndex: number };

function checkInvariants(centres: CentreIn[], seats: Map<string, Assignment>, cands: Map<string, CandidateIn>) {
  const used = new Map<string, number>();
  const seatTaken = new Set<string>();
  for (const a of seats.values()) {
    const c = centres.find((x) => x.id === a.centreId)!;
    expect(c.active).toBe(true); // nobody seated in a cancelled centre
    expect(a.seatNo).toBeGreaterThanOrEqual(1);
    expect(a.seatNo).toBeLessThanOrEqual(c.seats);
    const k = `${a.centreId}:${a.shift}:${a.seatNo}`;
    expect(seatTaken.has(k)).toBe(false); // one person per seat
    seatTaken.add(k);
    used.set(`${a.centreId}:${a.shift}`, (used.get(`${a.centreId}:${a.shift}`) ?? 0) + 1);
    if (cands.get(a.applicantId)!.needsGroundFloor) expect(a.seatNo).toBeLessThanOrEqual(c.groundFloorSeats);
    expect(cands.get(a.applicantId)!.districtPrefs.includes(a.district) || a.district === c.district).toBe(true);
  }
  for (const [k, n] of used) {
    const c = centres.find((x) => x.id === Number(k.split(':')[0]))!;
    expect(n).toBeLessThanOrEqual(c.seats); // invariant 2
  }
}

describe('allocation invariants under random action sequences', () => {
  it('capacity, one seat each, accessibility, determinism, minimal disturbance', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 3, max: 5 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.array(candidateArb(5), { minLength: 1, maxLength: 120 }),
        fc.array(
          fc.oneof(
            fc.record({ kind: fc.constant('late' as const), cands: fc.array(candidateArb(5), { maxLength: 20 }) }),
            fc.record({ kind: fc.constant('cancel' as const), centreIndex: fc.nat() }),
          ),
          { maxLength: 6 },
        ),
        (districts, seed, initial, actions: Action[]) => {
          const centres = generateCentres(5, 2, 0.02 + (seed % 5) / 100, seed);
          const cands = new Map<string, CandidateIn>();
          const fix = (c: CandidateIn) => ({ ...c, districtPrefs: c.districtPrefs.map((d) => ((d - 1) % districts) + 1) });
          const uniquePrefs = (c: CandidateIn) => new Set(c.districtPrefs).size === 3;
          const first = initial.map(fix).filter(uniquePrefs).filter((c) => !cands.has(c.applicantId) && cands.set(c.applicantId, c));

          // determinism: same input twice, same outcome; and input order does not matter
          const r1 = place(centres, [], first);
          const r2 = place(centres, [], [...first].reverse());
          expect(outcomeHash(r2)).toBe(outcomeHash(r1));

          const seats = new Map(r1.assignments.map((a) => [a.applicantId, a]));
          expect(seats.size).toBe(r1.assignments.length); // one seat each (invariant 3)
          checkInvariants(centres, seats, cands);

          for (const act of actions) {
            if (act.kind === 'late') {
              const fresh = act.cands.map(fix).filter(uniquePrefs).filter((c) => !cands.has(c.applicantId));
              fresh.forEach((c) => cands.set(c.applicantId, c));
              const r = place(centres, [...seats.values()], fresh);
              for (const a of r.assignments) {
                expect(seats.has(a.applicantId)).toBe(false);
                seats.set(a.applicantId, a);
              }
            } else {
              const active = centres.filter((c) => c.active);
              if (active.length <= 1) continue;
              const victim = active[act.centreIndex % active.length];
              victim.active = false;
              const before = new Map(seats);
              const affected = [...seats.values()].filter((a) => a.centreId === victim.id);
              affected.forEach((a) => seats.delete(a.applicantId));
              const r = place(centres, [...seats.values()], affected.map((a) => cands.get(a.applicantId)!), {
                firstDistrict: new Map(affected.map((a) => [a.applicantId, victim.district])),
                preferShift: new Map(affected.map((a) => [a.applicantId, a.shift])),
              });
              r.assignments.forEach((a) => seats.set(a.applicantId, a));
              // nobody outside the cancelled centre moved
              for (const [id, a] of before) {
                if (a.centreId !== victim.id) expect(seats.get(id)).toEqual(a);
              }
            }
            checkInvariants(centres, seats, cands);
          }
        },
      ),
      { numRuns: 300, seed: 20261205 },
    );
  });
});

describe('allocation at full scale', () => {
  it.runIf(process.env.FULL_SCALE === '1')('places 9 lakh applicants deterministically', () => {
    const centres = generateCentres(30, 15, 1, 1);
    const cands: CandidateIn[] = [];
    for (let i = 0; i < 900_000; i++) {
      const d1 = (i % 30) + 1;
      cands.push({
        applicantId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        districtPrefs: [d1, ((d1 + 6) % 30) + 1, ((d1 + 13) % 30) + 1],
        needsGroundFloor: i % 40 === 0,
        appliedAt: i * 1000,
      });
    }
    const t0 = Date.now();
    const a = place(centres, [], cands);
    const ms = Date.now() - t0;
    const b = place(centres, [], cands);
    expect(outcomeHash(a)).toBe(outcomeHash(b));
    console.log(`9 lakh placed in ${ms} ms; allocated ${a.assignments.length}, unallocated ${a.unallocated.length}`);
  }, 120_000);
});
