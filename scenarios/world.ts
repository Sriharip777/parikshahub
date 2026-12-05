import { redisClient } from '../packages/core/redis';
import { call, hashNum, must, rollNo, sleep, urls, waitFor, type Ctx } from './lib';

/**
 * The exam's life as idempotent stages. A scenario asks for the stage it
 * needs; stages already done are skipped. The world (seed, size) is stored
 * in Redis so separate runner invocations agree on the generated data.
 *
 *   seeded -> allocated -> released -> provisionalKeys -> examHeld
 *          -> scanned -> finalKeys -> scored -> published
 */
export const STAGES = ['seeded', 'allocated', 'released', 'provisionalKeys', 'examHeld', 'scanned', 'finalKeys', 'scored', 'published'] as const;
export type Stage = (typeof STAGES)[number];

const redis = redisClient(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true });
const KEY = 'ph:world';

export interface World {
  seed: number;
  size: number;
  districts: number;
  perDistrict: number;
  done: Stage[];
  offlineCentre?: number;
  absentWithSheet?: string;
  unreadable?: number;
  publishAt?: string;
  firstNormVersion?: number;
}

export async function getWorld(ctx: Ctx): Promise<World> {
  if (redis.status === 'wait') await redis.connect();
  const raw = await redis.get(KEY);
  if (raw) return JSON.parse(raw);
  const w: World = { seed: ctx.seed, size: ctx.size, districts: 5, perDistrict: 4, done: [] };
  await saveWorld(w);
  return w;
}
export async function saveWorld(w: World) {
  if (redis.status === 'wait') await redis.connect();
  await redis.set(KEY, JSON.stringify(w));
}
export async function closeWorld() {
  if (redis.status === 'ready') await redis.quit();
}

export const isPast = (w: World, s: Stage) => w.done.includes(s);

// ---------------- deterministic exam data ----------------
const LETTERS = ['A', 'B', 'C', 'D'];
export const CHANGED_QS = [12, 47, 103]; // shift 1: provisional key was wrong here
export const DROPPED_Q = 77; // shift 1: dropped in the final key
export const MULTI_Q = 33; // shift 2: two correct answers

export function trueKey(seed: number, shift: number): string[] {
  return Array.from({ length: 150 }, (_, q) => LETTERS[hashNum(`key:${seed}:${shift}:${q + 1}`) % 4]);
}
const next = (l: string) => LETTERS[(LETTERS.indexOf(l) + 1) % 4];

export function provisionalKey(seed: number, shift: number): string[][] {
  return trueKey(seed, shift).map((a, i) => {
    const q = i + 1;
    if (shift === 1 && CHANGED_QS.includes(q)) return [next(a)];
    if (shift === 2 && q === MULTI_Q) return [a, next(a)];
    return [a];
  });
}
export function finalKey(seed: number, shift: number): string[][] {
  return trueKey(seed, shift).map((a, i) => {
    const q = i + 1;
    if (shift === 1 && q === DROPPED_Q) return [];
    if (shift === 2 && q === MULTI_Q) return [a, next(a)];
    return [a];
  });
}

export function answersFor(seed: number, applicantId: string, shift: number): string {
  const key = trueKey(seed, shift);
  const ability = 0.3 + (hashNum(`ability:${seed}:${applicantId}`) % 600) / 1000;
  let out = '';
  for (let q = 0; q < 150; q++) {
    const r = (hashNum(`ans:${seed}:${applicantId}:${q}`) % 10_000) / 10_000;
    if (r < 0.08) out += '-';
    else if (r < 0.085) out += '*';
    else if (r < 0.085 + ability * 0.915) out += key[q];
    else out += next(key[q]);
  }
  return out;
}
export const isAbsent = (seed: number, id: string) => hashNum(`absent:${seed}:${id}`) % 100 < 3;
export const isUnreadable = (seed: number, id: string) => hashNum(`unread:${seed}:${id}`) % 1000 < 6;
export function scannedAnswers(seed: number, id: string, shift: number) {
  const a = answersFor(seed, id, shift);
  if (!isUnreadable(seed, id)) return a;
  const q = hashNum(`unreadq:${seed}:${id}`) % 150;
  return a.slice(0, q) + '?' + a.slice(q + 1);
}

export interface Seat {
  applicantId: string;
  centreId: number;
  shift: number;
  seatNo: number;
  rollNo: string;
  district: number;
}

export async function seats(): Promise<Seat[]> {
  const snap = await must<string[]>('GET', `${urls.allocation}/admin/allocation/snapshot`);
  const centres = await must<{ id: number; district: number }[]>('GET', `${urls.allocation}/admin/centres`);
  const d = new Map(centres.map((c) => [c.id, c.district]));
  return snap
    .map((s) => {
      const [applicantId, c, sh, n] = s.split(':');
      const centreId = Number(c);
      return { applicantId, centreId, shift: Number(sh), seatNo: Number(n), rollNo: rollNo(Number(sh), centreId, Number(n)), district: d.get(centreId)! };
    })
    .sort((a, b) => (a.applicantId < b.applicantId ? -1 : 1));
}

// ---------------- stages ----------------
export async function ensure(ctx: Ctx, target: Stage): Promise<World> {
  const w = await getWorld(ctx);
  for (const s of STAGES) {
    if (!w.done.includes(s)) {
      ctx.step(`stage: ${s}`);
      await STAGE_FNS[s](ctx, w);
      w.done.push(s);
      await saveWorld(w);
    }
    if (s === target) break;
  }
  return w;
}

const STAGE_FNS: Record<Stage, (ctx: Ctx, w: World) => Promise<void>> = {
  async seeded(_ctx, w) {
    // capacity ~1.3x the candidates, spread over districts x centres x 3 shifts
    const seatScale = (w.size * 1.3) / (w.districts * w.perDistrict * 3 * 700);
    await must('POST', `${urls.allocation}/admin/centres/seed`, { districts: w.districts, perDistrict: w.perDistrict, seatScale, seed: w.seed });
    await must('POST', `${urls.application}/admin/seed`, { count: w.size, seed: w.seed, districts: w.districts });
    await waitFor('allocation knows every applicant', async () => (await must('GET', `${urls.allocation}/admin/allocation/check`)).eligible >= w.size, 300_000, 1000);
  },
  async allocated() {
    await must('POST', `${urls.allocation}/admin/allocation/runs`, { kind: 'FULL' });
    await waitFor('FULL allocation done', async () => (await must<any[]>('GET', `${urls.allocation}/admin/allocation/runs`)).some((r) => r.kind === 'FULL' && r.status === 'DONE'), 300_000, 1000);
  },
  async released() {
    await must('POST', `${urls.allocation}/admin/admit-cards/release`);
    await waitForCards();
  },
  async provisionalKeys(_ctx, w) {
    for (const shift of [1, 2, 3]) await must('POST', `${urls.scoring}/admin/keys`, { shift, stage: 'PROVISIONAL', answers: provisionalKey(w.seed, shift) });
    await waitFor('application saw provisional keys', async () => true, 1000);
  },
  async examHeld(ctx, w) {
    await holdExam(ctx, w);
  },
  async scanned(ctx) {
    await resolveReviewsAndClose(ctx);
  },
  async finalKeys(_ctx, w) {
    for (const shift of [1, 2, 3]) {
      const reasons: Record<string, string> = {};
      if (shift === 1) {
        for (const q of CHANGED_QS) reasons[String(q)] = 'objection upheld: provisional answer was wrong';
        reasons[String(DROPPED_Q)] = 'question ambiguous: dropped, +1 to everyone';
      }
      await must('POST', `${urls.scoring}/admin/keys`, { shift, stage: 'FINAL', answers: finalKey(w.seed, shift), reasons });
    }
  },
  async scored(ctx, w) {
    // Deliberate fault for scenario 14: the first normalisation of shift 2
    // uses a buggy statistics query. A worker is also killed mid-run (scenario 11).
    await must('POST', `${urls.scoring}/admin/chaos/crash`, { worker: 'scoring-worker', afterJobs: 2 });
    const run = await must('POST', `${urls.scoring}/admin/scoring/runs`, { reason: 'final keys published', statsBug: { shift: 2 } });
    ctx.step(`scoring run ${run.id}: ${run.total} sheets in ${run.tasks} tasks (worker will be killed after 2 tasks)`);
    const done = await waitScoringRun(run.id);
    w.firstNormVersion = done.normVersion; // revision 1 publishes this (buggy) version
  },
  async published(ctx, w) {
    // The real ratio (3,200 of 9 lakh) gives a scaled-down exam only ~40 posts,
    // where a small correction rarely moves the selection boundary. Use 10% so
    // scenario 14 exercises department notifications.
    const posts = Math.max(40, Math.round(w.size * 0.1));
    await must('POST', `${urls.results}/admin/departments/seed`, { count: 40, totalPosts: posts });
    const norm = await waitFor('results has complete scores', async () => {
      // a publish time in the past is refused only after the completeness check passes
      const r = await call('POST', `${urls.results}/admin/revisions`, { normVersion: w.firstNormVersion, reason: 'probe', publishAt: new Date(Date.now() - 1e12).toISOString() });
      return r.status === 400 ? true : r.status === 201 ? true : false; // 400 = complete, only the time was refused
    }, 120_000, 1000);
    void norm;
    const now = new Date((await must('GET', `${urls.results}/admin/clock`)).now);
    const publishAt = new Date(Math.ceil((now.getTime() + 10 * 60_000) / 60_000) * 60_000);
    const rev = await must('POST', `${urls.results}/admin/revisions`, { normVersion: w.firstNormVersion, reason: 'Final result', publishAt: publishAt.toISOString() });
    ctx.step(`revision ${rev.revision} scheduled for ${publishAt.toISOString()}`);
    w.publishAt = publishAt.toISOString();
    await waitFor('portal loaded revision 1', async () => (await must('GET', `${urls.portal}/admin/readmodel/stats`)).revisions.includes('1'), 120_000, 1000);
  },
};

export async function waitForCards(timeoutMs = 600_000) {
  return waitFor(
    'all admit cards issued, no gaps or duplicates',
    async () => {
      const s = await must('GET', `${urls.allocation}/admin/admit-cards/summary`);
      return s.gaps === 0 && s.duplicates === 0 && s.issued === s.seated ? s : false;
    },
    timeoutMs,
    1000,
  );
}

export async function waitScoringRun(runId: string) {
  return waitFor('scoring run normalised', async () => (await must<any[]>('GET', `${urls.scoring}/admin/scoring/runs`)).find((r) => r.id === runId && r.status === 'NORMALISED'), 600_000, 1000);
}

/** Upload every present candidate's sheet, with the scanning faults of scenarios 7 and 15. */
async function holdExam(ctx: Ctx, w: World) {
  const all = await seats();
  const byBatch = new Map<string, Seat[]>();
  for (const s of all) {
    const k = `${s.district}|${s.centreId}|${s.shift}`;
    byBatch.set(k, [...(byBatch.get(k) ?? []), s]);
  }
  const keys = [...byBatch.keys()].sort();
  // scenario 15: one centre is offline: its attendance comes last, out of order
  const offline = all[0].centreId;
  w.offlineCentre = offline;
  const offlineSeats = all.filter((s) => s.centreId === offline);
  const absentWithSheet = offlineSeats.find((s) => !isUnreadable(w.seed, s.applicantId)) ?? offlineSeats[0];
  w.absentWithSheet = absentWithSheet.applicantId;
  w.unreadable = all.filter((s) => !isAbsent(w.seed, s.applicantId) && isUnreadable(w.seed, s.applicantId) && s.applicantId !== absentWithSheet.applicantId).length;

  const sheetsOf = (list: Seat[]) =>
    list
      .filter((s) => !isAbsent(w.seed, s.applicantId) || s.applicantId === absentWithSheet.applicantId)
      .map((s) => ({ rollNo: s.rollNo, shift: s.shift, answers: s.applicantId === absentWithSheet.applicantId ? answersFor(w.seed, s.applicantId, s.shift) : scannedAnswers(w.seed, s.applicantId, s.shift) }));

  // attendance for every centre except the offline one, before or after uploads (any order is fine)
  const attendanceFor = (list: Seat[], seq: number, overrideAllPresent = false) => ({
    shift: list[0].shift,
    seq,
    recordedAt: new Date().toISOString(),
    entries: list.map((s) => ({ rollNo: s.rollNo, present: overrideAllPresent ? true : !isAbsent(w.seed, s.applicantId) && s.applicantId !== absentWithSheet.applicantId })),
  });

  let n = 0;
  const pool = [...keys];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (pool.length) {
        const k = pool.shift()!;
        const list = byBatch.get(k)!;
        const [district, centre, shift] = k.split('|').map(Number);
        const hubId = `hub-D${district}`;
        const batchId = `S${w.seed}-C${centre}-S${shift}`;
        const isFirst = k === keys[0];
        const r = await must('POST', `${urls.hub}/admin/upload`, {
          hubId,
          batchId,
          sheets: sheetsOf(list),
          faults: isFirst ? { breakAfter: Math.floor(list.length / 2), damageInTransit: [1] } : {},
        });
        if (isFirst) {
          ctx.step(`batch ${batchId}: connection broke after ${r.sent}/${r.of} sheets`);
          const res = await must('POST', `${urls.hub}/admin/resume`, { hubId, batchId });
          ctx.step(`batch ${batchId}: resumed, sent ${res.resumed} missing sheets`);
        }
        if (k === keys[1]) {
          const dup = await must('POST', `${urls.hub}/admin/reupload`, { hubId, batchId, asBatchId: `${batchId}-again` });
          ctx.step(`batch ${batchId}: uploaded twice (as ${dup.batchId}): ${JSON.stringify(dup.outcomes)}`);
        }
        if (centre !== offline) await must('POST', `${urls.hub}/admin/attendance`, { centreId: centre, ...attendanceFor(list, 1) });
        n += list.length;
      }
    }),
  );
  ctx.step(`uploaded sheets for ${n} seats in ${keys.length} batches`);
  // offline centre: real attendance (seq 2) arrives first, then a stale report (seq 1)
  await sleep(2000);
  for (const shift of [1, 2, 3]) {
    const list = offlineSeats.filter((s) => s.shift === shift);
    if (!list.length) continue;
    await must('POST', `${urls.hub}/admin/attendance`, { centreId: offline, ...attendanceFor(list, 2) });
    await must('POST', `${urls.hub}/admin/attendance`, { centreId: offline, ...attendanceFor(list, 1, true) });
  }
  ctx.step(`offline centre ${offline}: attendance arrived late and out of order`);
  await waitFor(
    'scan readers caught up',
    async () => {
      const s = await must('GET', `${urls.scanning}/admin/scanning/summary`);
      const busy = s.byStatus.filter((x: any) => ['RECEIVED', 'READ'].includes(x.status)).reduce((a: number, x: any) => a + x.n, 0);
      return busy === 0 ? s : false;
    },
    600_000,
    1000,
  );
}

/** People resolve the review queue; then every shift is closed. */
export async function resolveReviewsAndClose(ctx: Ctx) {
  const w = await getWorld(ctx);
  const seatByRoll = new Map((await seats()).map((s) => [s.rollNo, s]));
  for (;;) {
    const open = await must<any[]>('GET', `${urls.scanning}/admin/review?status=OPEN&limit=500`);
    if (!open.length) break;
    for (const item of open) {
      if (item.reason === 'UNREADABLE_MARKS') {
        // the reviewer reads the sheet; we know what the candidate marked
        const s = await sheetById(item.sheetId);
        const seat = seatByRoll.get(s.rollNo)!;
        await must('POST', `${urls.scanning}/admin/review/${item.sheetId}/resolve`, { action: 'ACCEPT', answers: answersFor(w.seed, seat.applicantId, seat.shift), note: 'read by reviewer' });
      } else {
        await must('POST', `${urls.scanning}/admin/review/${item.sheetId}/resolve`, { action: 'REJECT', note: item.reason });
      }
    }
  }
  await waitFor('nothing waiting at scanning', async () => {
    const s = await must('GET', `${urls.scanning}/admin/scanning/summary`);
    return s.byStatus.filter((x: any) => ['RECEIVED', 'READ', 'HELD'].includes(x.status)).length === 0;
  }, 120_000);
  for (const shift of [1, 2, 3]) {
    const r = await call('POST', `${urls.scanning}/admin/shifts/${shift}/close`, {});
    ctx.step(`close shift ${shift}: ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  }
  await waitFor('scoring saw every shift complete', async () => (await must<any[]>('GET', `${urls.scoring}/admin/shifts`)).filter((s) => s.complete).length === 3, 60_000);
}

const sheetCache = new Map<string, any>();
async function sheetById(sheetId: string) {
  if (sheetCache.has(sheetId)) return sheetCache.get(sheetId);
  // the review item does not carry the roll; look it up through the image
  const img = await call<string>('GET', `${urls.scanning}/internal/sheets/${sheetId}/image`);
  const m = /roll=(\d+)/.exec(String(img.body));
  const s = { rollNo: m?.[1] };
  sheetCache.set(sheetId, s);
  return s;
}
