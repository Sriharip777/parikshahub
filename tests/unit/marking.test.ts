import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildMerit, meritHash } from '../../services/results/merit';
import { explainKeyChange, normalise, round2, scoreSheet, stats } from '../../services/scoring/marking';

const key = (s: string) => s.split('').map((c) => [c]);
const pad = (s: string, c: string) => s + c.repeat(150 - s.length);

describe('marking', () => {
  it('+1 correct, -0.25 wrong, 0 blank', () => {
    const k = key(pad('ABCD', 'A'));
    const r = scoreSheet(pad('ABDC-', '-'), k);
    expect(r).toEqual({ raw: 2 - 0.5, correct: 2, wrong: 2, blank: 146, dropped: 0 });
  });
  it('multiple marks count as wrong', () => {
    expect(scoreSheet(pad('*', '-'), key(pad('A', 'A'))).wrong).toBe(1);
  });
  it('a dropped question gives everyone +1, whatever they marked', () => {
    const k = key(pad('', 'A'));
    k[0] = [];
    for (const m of ['A', 'B', '-', '*']) expect(scoreSheet(pad(m, '-'), k).raw).toBe(1);
  });
  it('a question with two correct answers accepts either', () => {
    const k = key(pad('', 'A'));
    k[0] = ['A', 'C'];
    expect(scoreSheet(pad('C', '-'), k).raw).toBe(1);
    expect(scoreSheet(pad('B', '-'), k).raw).toBe(-0.25);
  });
  it('quarter marks never accumulate float error', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom('A', 'B', 'C', 'D', '-', '*'), { minLength: 150, maxLength: 150 }), (marks) => {
        const r = scoreSheet(marks.join(''), key('A'.repeat(150)));
        expect(r.raw * 4).toBe(Math.round(r.raw * 4));
        expect(r.correct + r.wrong + r.blank + r.dropped).toBe(150);
      }),
    );
  });
});

describe('normalisation', () => {
  it('follows the formula and rounds to 2 places', () => {
    const shift = stats([10, 20, 30]);
    const all = stats([10, 20, 30, 40, 50, 60]);
    const expected = round2(((30 - shift.mean) / shift.sd) * all.sd + all.mean);
    expect(normalise(30, shift, all)).toBe(expected);
    expect(String(normalise(30, shift, all)).split('.')[1]?.length ?? 0).toBeLessThanOrEqual(2);
  });
  it('a shift with no spread gets the overall mean', () => {
    expect(normalise(5, stats([5, 5, 5]), stats([1, 5, 9]))).toBe(5);
  });
  it('round2 is half away from zero', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(2.344)).toBe(2.34);
  });
});

describe('explanations', () => {
  it('names each changed question and the effect on the candidate', () => {
    const before = key(pad('ABC', 'A'));
    const after = key(pad('ADC', 'A'));
    after[2] = [];
    const lines = explainKeyChange(pad('ADB', 'A'), before, after, 1);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Q2');
    expect(lines[0]).toContain('+1.25');
    expect(lines[1]).toContain('dropped');
  });
});

describe('merit', () => {
  const base = { rollNo: 'r', shift: 1, raw: 0, correct: 0 };
  it('breaks ties by fewer wrong answers, then earlier date of birth', () => {
    const m = buildMerit(
      [
        { ...base, applicantId: 'c', normalised: 50, wrong: 3, dateOfBirth: '2000-01-01' },
        { ...base, applicantId: 'b', normalised: 50, wrong: 2, dateOfBirth: '2001-01-01' },
        { ...base, applicantId: 'a', normalised: 50, wrong: 2, dateOfBirth: '1999-01-01' },
        { ...base, applicantId: 'd', normalised: 60, wrong: 9, dateOfBirth: '2002-01-01' },
      ],
      [{ id: 'D01', posts: 2 }],
    );
    expect(m.map((r) => r.applicantId)).toEqual(['d', 'a', 'b', 'c']);
    expect(m.map((r) => r.selectedDepartment)).toEqual(['D01', 'D01', null, null]);
  });
  it('is independent of input order (same hash)', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ applicantId: fc.uuid(), normalised: fc.integer({ min: 0, max: 5 }), wrong: fc.integer({ min: 0, max: 3 }), dateOfBirth: fc.constantFrom('2000-01-01', '2001-01-01') }), { maxLength: 50 }),
        (rows) => {
          const uniq = [...new Map(rows.map((r) => [r.applicantId, { ...base, ...r }])).values()];
          const d = [{ id: 'D01', posts: 3 }];
          expect(meritHash(buildMerit(uniq, d))).toBe(meritHash(buildMerit([...uniq].reverse(), d)));
        },
      ),
    );
  });
});
