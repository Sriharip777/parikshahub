/**
 * Marking and normalisation as pure functions over versioned data.
 * Marks are kept in quarter-mark integers internally, so +1 / -0.25 never
 * accumulates floating-point error.
 *
 * Decisions (docs/solution.md):
 *  - '*' (more than one bubble filled) is treated as a wrong answer.
 *  - A dropped question (empty accepted list) gives +1 to every candidate,
 *    whatever they marked, and counts as neither correct nor wrong.
 *  - Standard deviation is the population SD (all candidates, not a sample).
 *  - If a shift's SD is 0, everyone in that shift gets the overall mean.
 *  - Rounding: half away from zero, to 2 decimal places.
 */

export type Key = string[][]; // per question: accepted options; [] = dropped

export interface Marked {
  raw: number;
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
}

export function markQuestion(mark: string, accepted: string[]): number {
  if (accepted.length === 0) return 4; // dropped: +1 for everyone
  if (mark === '-') return 0;
  if (mark === '*') return -1;
  return accepted.includes(mark) ? 4 : -1;
}

export function scoreSheet(answers: string, key: Key): Marked {
  let q4 = 0;
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  let dropped = 0;
  for (let i = 0; i < key.length; i++) {
    const m = answers[i];
    const acc = key[i];
    const v = markQuestion(m, acc);
    q4 += v;
    if (acc.length === 0) dropped++;
    else if (m === '-') blank++;
    else if (v > 0) correct++;
    else wrong++;
  }
  return { raw: q4 / 4, correct, wrong, blank, dropped };
}

export function round2(x: number): number {
  const s = Math.sign(x);
  return (s * Math.round(Math.abs(x) * 100 + 1e-9)) / 100;
}

export interface Stats {
  mean: number;
  sd: number;
  n: number;
}

export function stats(values: number[]): Stats {
  const n = values.length;
  if (n === 0) return { mean: 0, sd: 0, n: 0 };
  // sum in quarter-marks (integers) for an exact mean
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  return { mean, sd: Math.sqrt(variance), n };
}

export function normalise(raw: number, shift: Stats, overall: Stats): number {
  if (shift.sd === 0) return round2(overall.mean);
  return round2(((raw - shift.mean) / shift.sd) * overall.sd + overall.mean);
}

/** Human-readable reasons a candidate's marks differ between two key versions. */
export function explainKeyChange(answers: string, before: Key | null, after: Key, shift: number): string[] {
  if (!before) return [];
  const out: string[] = [];
  for (let i = 0; i < after.length; i++) {
    const b = [...(before[i] ?? [])].sort().join('/');
    const a = [...after[i]].sort().join('/');
    if (a === b) continue;
    const m = answers[i];
    const delta = (markQuestion(m, after[i]) - markQuestion(m, before[i] ?? [])) / 4;
    const what = after[i].length === 0 ? 'question dropped, +1 for everyone' : `key changed ${b || 'none'} -> ${a}`;
    out.push(`Shift ${shift} Q${i + 1}: ${what}; you marked ${m === '-' ? 'nothing' : m}; ${delta >= 0 ? '+' : ''}${delta} marks`);
  }
  return out;
}
