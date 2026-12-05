import { createHash } from 'node:crypto';

/**
 * Merit as a pure function of score entries + dates of birth + departments.
 * Order: normalised marks (high first), then fewer wrong answers, then
 * earlier date of birth, then applicant id (decision: the brief's rules can
 * still tie; the id makes the order total and reproducible).
 * Selection: departments in id order fill their posts from the top.
 */
export interface MeritInput {
  applicantId: string;
  rollNo: string;
  shift: number;
  raw: number;
  normalised: number;
  correct: number;
  wrong: number;
  dateOfBirth: string;
}

export interface MeritRow extends MeritInput {
  rank: number;
  selectedDepartment: string | null;
}

export function buildMerit(entries: MeritInput[], departments: { id: string; posts: number }[]): MeritRow[] {
  const sorted = [...entries].sort(
    (a, b) =>
      b.normalised - a.normalised ||
      a.wrong - b.wrong ||
      (a.dateOfBirth < b.dateOfBirth ? -1 : a.dateOfBirth > b.dateOfBirth ? 1 : 0) ||
      (a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0),
  );
  const seats: string[] = [];
  for (const d of [...departments].sort((x, y) => (x.id < y.id ? -1 : 1))) for (let i = 0; i < d.posts; i++) seats.push(d.id);
  return sorted.map((e, i) => ({ ...e, rank: i + 1, selectedDepartment: seats[i] ?? null }));
}

export function meritHash(rows: { rank: number; applicantId: string; normalised: number; selectedDepartment: string | null }[]): string {
  const h = createHash('sha256');
  for (const r of [...rows].sort((a, b) => a.rank - b.rank)) h.update(`${r.rank}:${r.applicantId}:${r.normalised.toFixed(2)}:${r.selectedDepartment ?? '-'}\n`);
  return h.digest('hex');
}
