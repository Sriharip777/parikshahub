import { checkRevokedCards, checkSeats } from './invariants';
import { call, must, sleep, urls, waitFor, type Scenario } from './lib';
import { ensure, getWorld, isPast, saveWorld, seats, waitForCards } from './world';

export const scenario2: Scenario = {
  id: '2',
  title: 'Allocation: capacity, accessibility, identical on re-run',
  async run(ctx) {
    await ensure(ctx, 'allocated');
    await checkSeats(ctx);
    const v = await must('POST', `${urls.allocation}/admin/allocation/verify`);
    ctx.step(`recomputed the FULL run from its recorded inputs in ${v.recomputeMs} ms`);
    ctx.check('INV-3 re-running allocation on the same data gives the identical result', v.identical, `output ${String(v.storedOutputHash).slice(0, 12)} vs ${String(v.recomputedOutputHash).slice(0, 12)}`);
    const again = await must('POST', `${urls.allocation}/admin/allocation/runs`, { kind: 'FULL' });
    const runs = await must<any[]>('GET', `${urls.allocation}/admin/allocation/runs`);
    ctx.check('asking for the FULL run again does not reallocate', runs.filter((r) => r.kind === 'FULL').length === 1 && again.status === 'DONE');
    ctx.step('the 9-lakh version of this check runs in tests/unit (FULL_SCALE=1): ~1.2 s per run');
  },
};

export const scenario4: Scenario = {
  id: '4',
  title: 'Admit cards in the background; a worker is killed halfway',
  async run(ctx) {
    const w = await ensure(ctx, 'allocated');
    if (isPast(w, 'released')) {
      ctx.step('cards already released in this world (the kill happened then): checking the outcome; reset the stack to replay the kill');
      const sweep = await must('POST', `${urls.allocation}/admin/admit-cards/sweep`);
      ctx.check('gap sweep finds nothing to repair', sweep.queued === 0, `${sweep.queued} queued`);
    } else {
      // kill the card worker after ~40% of the cards
      const seated = (await must('GET', `${urls.allocation}/admin/admit-cards/summary`)).seated;
      const after = Math.max(5, Math.floor(seated * 0.4));
      await must('POST', `${urls.allocation}/admin/chaos/crash`, { worker: 'cards-worker', afterJobs: after });
      ctx.step(`cards-worker will be killed after ${after} of ${seated} cards`);
      // scenario 6 runs at the same time: candidates poll while cards are made
      await ensureStatusLoad(ctx, () => must('POST', `${urls.allocation}/admin/admit-cards/release`));
      w.done.push('released');
      await saveWorld(w);
    }
    const s = await waitForCards();
    ctx.check('every seated candidate has exactly one current card (no gaps)', s.gaps === 0 && s.issued === s.seated, `${s.issued}/${s.seated}`);
    ctx.check('no candidate has two issued cards (no duplicates)', s.duplicates === 0, `${s.duplicates}`);
  },
};

/** Scenario 6 core: many candidates polling their card while generation runs. */
async function ensureStatusLoad(ctx: import('./lib').Ctx, trigger?: () => Promise<unknown>) {
  const w = await getWorld(ctx);
  const all = await seats();
  // spread the sample over the whole queue (cards are made in applicant-id order)
  const sample = all.filter((_, i) => i % Math.max(1, Math.floor(all.length / 200)) === 0).slice(0, 200);
  const tokens: string[] = [];
  for (const s of sample) {
    const dob = (await must('GET', `${urls.application}/applicants/${s.applicantId}`)).dateOfBirth;
    const r = await call('POST', `${urls.portal}/auth/login`, { applicantId: s.applicantId, dateOfBirth: dob }, { noAdmin: true });
    if (r.status === 200) tokens.push(r.body.token);
  }
  let requests = 0;
  let errors = 0;
  const statuses: Record<string, number> = {};
  let done = false;
  const poll = Promise.all(
    tokens.map(async (t) => {
      while (!done) {
        const r = await call('GET', `${urls.portal}/me/admit-card`, undefined, { token: t, noAdmin: true, timeoutMs: 10_000 }).catch(() => ({ status: 599, body: null }));
        requests++;
        if (r.status >= 500) errors++;
        else statuses[r.body?.status ?? r.status] = (statuses[r.body?.status ?? r.status] ?? 0) + 1;
        await sleep(200);
      }
    }),
  );
  if (trigger) await trigger();
  await waitForCards();
  await sleep(1500);
  done = true;
  await poll;
  void w;
  ctx.step(`${tokens.length} candidates polled ${requests} times during generation: ${JSON.stringify(statuses)}`);
  ctx.check('scenario 6: status lookups never failed during generation', errors === 0 && requests > tokens.length, `${errors} errors / ${requests}`);
  ctx.check('scenario 6: candidates saw where their card was', (statuses.READY ?? 0) > 0, trigger ? `GENERATING seen ${statuses.GENERATING ?? 0} times, then READY` : 'all READY');
  if (trigger) ctx.check('scenario 6: "in the queue" status shown while generation ran', (statuses.GENERATING ?? 0) > 0);
}

export const scenario6: Scenario = {
  id: '6',
  title: 'Thousands check their admit card while generation runs',
  async run(ctx) {
    const w = await ensure(ctx, 'allocated');
    if (!isPast(w, 'released')) {
      await ensureStatusLoad(ctx, () => must('POST', `${urls.allocation}/admin/admit-cards/release`));
      w.done.push('released');
      await saveWorld(w);
    } else {
      ctx.step('cards already released; measuring lookups against the finished read model');
      await ensureStatusLoad(ctx);
    }
  },
};

export const scenario5: Scenario = {
  id: '5',
  title: 'Photo updated after the card: only that card, ahead of the bulk run',
  async run(ctx) {
    const w = await ensure(ctx, 'allocated');
    const all = await seats();
    const target = all[Math.floor(ctx.rand() * all.length)];
    let bulkRunning = false;
    if (!isPast(w, 'released')) {
      await must('POST', `${urls.allocation}/admin/admit-cards/release`);
      w.done.push('released');
      await saveWorld(w);
      bulkRunning = true;
    }
    const before = await must('GET', `${urls.allocation}/admin/admit-cards/summary`);
    const othersBefore = before.issued;
    if (bulkRunning) await waitFor('target has its first card', async () => (await must<any[]>('GET', `${urls.allocation}/admin/admit-cards/${target.applicantId}`)).length > 0, 300_000);
    const prev = await must<any[]>('GET', `${urls.allocation}/admin/admit-cards/${target.applicantId}`);
    const t0 = Date.now();
    await must('PUT', `${urls.application}/applicants/${target.applicantId}/photo`, { imageBase64: Buffer.from(`photo-${ctx.seed}-${Date.now()}`).toString('base64') });
    const card = await waitFor(
      'new card for the new photo',
      async () => {
        const cards = await must<any[]>('GET', `${urls.allocation}/admin/admit-cards/${target.applicantId}`);
        return cards.length > prev.length && cards[0].status === 'ISSUED' ? cards : false;
      },
      120_000,
      200,
    );
    const ms = Date.now() - t0;
    const mid = await must('GET', `${urls.allocation}/admin/admit-cards/summary`);
    ctx.step(`reissued in ${ms} ms; bulk progress at that moment ${mid.issued}/${mid.seated}`);
    if (bulkRunning) ctx.check('urgent reissue finished while the bulk run was still going', mid.issued < mid.seated || ms < 5000, `${mid.issued}/${mid.seated}`);
    ctx.check('the old card was revoked, the new one issued', card[1]?.status === 'REVOKED' && card[0].status === 'ISSUED', `${card.length} versions`);
    const portal = await waitFor('QR shows old card invalid', async () => {
      const v = await call('GET', `${urls.portal}/verify/card/${card[1].id}`, undefined, { noAdmin: true });
      return v.body?.valid === false ? v : false;
    }, 30_000);
    ctx.check('INV-8 old card INVALID in the QR check', portal.body.status === 'INVALID');
    await waitForCards();
    const after = await must('GET', `${urls.allocation}/admin/admit-cards/summary`);
    if (!bulkRunning) ctx.check('only this candidate\'s card was regenerated', after.revoked - before.revoked === 1 && after.issued === othersBefore, `revoked +${after.revoked - before.revoked}`);
  },
};

export const scenario3: Scenario = {
  id: '3',
  title: 'A centre cancels three days before: move only its candidates',
  async run(ctx) {
    await ensure(ctx, 'released');
    const centres = await must<any[]>('GET', `${urls.allocation}/admin/centres`);
    const all = await seats();
    const counts = new Map<number, number>();
    for (const s of all) counts.set(s.centreId, (counts.get(s.centreId) ?? 0) + 1);
    const victim = centres
      .filter((c) => c.status === 'ACTIVE')
      .sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))[0];
    const affected = all.filter((s) => s.centreId === victim.id);
    const before = new Set(await must<string[]>('GET', `${urls.allocation}/admin/allocation/snapshot`));
    const oldCards = new Map<string, string>();
    for (const s of affected.slice(0, 50)) oldCards.set(s.applicantId, (await must<any[]>('GET', `${urls.allocation}/admin/admit-cards/${s.applicantId}`))[0].id);
    ctx.step(`cancelling centre ${victim.id} (district ${victim.district}) with ${affected.length} candidates`);
    await must('POST', `${urls.allocation}/admin/centres/${victim.id}/cancel`);
    await waitFor('cancellation run done', async () => (await must<any[]>('GET', `${urls.allocation}/admin/allocation/runs`)).some((r) => r.kind === 'CANCELLATION' && r.centreId === victim.id && r.status === 'DONE'), 120_000);
    await waitForCards();
    const after = new Set(await must<string[]>('GET', `${urls.allocation}/admin/allocation/snapshot`));
    const affectedIds = new Set(affected.map((s) => s.applicantId));
    const othersMoved = [...before].filter((x) => !affectedIds.has(x.split(':')[0]) && !after.has(x)).length;
    const stillThere = [...after].filter((x) => Number(x.split(':')[1]) === victim.id).length;
    const unalloc = await must<any[]>('GET', `${urls.allocation}/admin/unallocated`);
    const moved = affected.length - unalloc.filter((u) => affectedIds.has(u.applicantId)).length;
    ctx.check('nobody outside the cancelled centre moved', othersMoved === 0, `${othersMoved}`);
    ctx.check('nobody is left in the cancelled centre', stillThere === 0, `${stillThere}`);
    ctx.check('affected candidates got new seats', moved === affected.length, `${moved}/${affected.length} (rest reported unallocated)`);
    await checkSeats(ctx);
    let invalid = 0;
    for (const [, cardId] of oldCards) if ((await call('GET', `${urls.portal}/verify/card/${cardId}`, undefined, { noAdmin: true })).body?.valid === false) invalid++;
    ctx.check('INV-8 their old admit cards show INVALID', invalid === oldCards.size, `${invalid}/${oldCards.size}`);
    // each moved candidate is told exactly once
    const sample = affected.slice(0, 30);
    let once = 0;
    for (const s of sample) {
      const n = await waitFor('reissue notice', async () => {
        const rows = (await must<any[]>('GET', `${urls.notify}/admin/notifications?candidateId=${s.applicantId}`)).filter((x) => x.notificationKey.startsWith('card-reissue:'));
        return rows.length ? rows : false;
      }, 60_000);
      if (n.length === 1) once++;
    }
    ctx.check('INV-9 each moved candidate notified once', once === sample.length, `${once}/${sample.length} sampled`);
    await checkRevokedCards(ctx, 100);
  },
};
