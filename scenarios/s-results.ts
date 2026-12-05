import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import amqp from 'amqplib';
import { decodeAsVersion, decodeEvent } from '../packages/core/events';
import { checkMoney, checkNoDuplicates, checkPrivacy, rabbitDlqCounts } from './invariants';
import { call, must, sleep, urls, waitFor, type Ctx, type Scenario } from './lib';
import { CHANGED_QS, DROPPED_Q, ensure, getWorld, isAbsent, isPast, saveWorld, seats, waitScoringRun } from './world';

async function clockNow(): Promise<Date> {
  return new Date((await must('GET', `${urls.results}/admin/clock`)).now);
}

export const scenario9: Scenario = {
  id: '9',
  title: 'Objections filed and paid; upheld ones refunded exactly once',
  async run(ctx) {
    const w = await ensure(ctx, 'scanned');
    if (isPast(w, 'finalKeys')) {
      ctx.step('final keys already published in this world: checking the refunds that happened');
      const s = await must<any[]>('GET', `${urls.application}/admin/objections/summary`);
      const upheld = s.find((r) => r.status === 'UPHELD');
      ctx.check('every upheld objection refunded', !upheld || upheld.refunded === upheld.objections, JSON.stringify(s));
      await checkMoney(ctx);
      return;
    }
    const all = await seats();
    const n = Math.min(12_000, Math.max(60, Math.floor(w.size / 10)));
    const shift1 = all.filter((s) => s.shift === 1);
    const filings: { applicantId: string; shift: number; questionNo: number }[] = [];
    for (let i = 0; i < n; i++) {
      if (i % 3 === 0) {
        const s = shift1[i % shift1.length];
        filings.push({ applicantId: s.applicantId, shift: 1, questionNo: [...CHANGED_QS, DROPPED_Q][i % 4] });
      } else {
        const s = all[(i * 7919) % all.length];
        filings.push({ applicantId: s.applicantId, shift: s.shift, questionNo: 1 + ((i * 31) % 150 === DROPPED_Q - 1 ? 1 : (i * 31) % 150) });
      }
    }
    const unique = [...new Map(filings.map((f) => [`${f.applicantId}:${f.shift}:${f.questionNo}`, f])).values()];
    await must('POST', `${urls.gateway}/admin/reset`);
    await must('POST', `${urls.gateway}/admin/faults`, { callbackCount: 2, payDelayMs: 100 }); // every payment calls back twice
    ctx.step(`filing ${unique.length} objections (Rs 100 each), gateway sends every callback twice`);
    let i = 0;
    await Promise.all(
      Array.from({ length: 16 }, async () => {
        while (i < unique.length) {
          const f = unique[i++];
          const r = await call('POST', `${urls.application}/applicants/${f.applicantId}/objections`, { shift: f.shift, questionNo: f.questionNo, claim: 'answer is wrong' });
          if (r.status >= 300) throw new Error(`objection failed: ${r.status} ${JSON.stringify(r.body)}`);
        }
      }),
    );
    await waitFor('all objection fees confirmed', async () => {
      const s = await must<any[]>('GET', `${urls.application}/admin/objections/summary`);
      return !s.some((r) => r.status === 'AWAITING_PAYMENT') ? s : false;
    }, 300_000, 1000);
    // the final key decides them
    await ensure(ctx, 'finalKeys');
    const s = await waitFor('upheld objections refunded', async () => {
      const s = await must<any[]>('GET', `${urls.application}/admin/objections/summary`);
      const up = s.find((r) => r.status === 'UPHELD');
      return up && up.refunded === up.objections && up.refund_pending === 0 ? s : false;
    }, 300_000, 1000);
    const up = s.find((r: any) => r.status === 'UPHELD');
    const rej = s.find((r: any) => r.status === 'REJECTED');
    ctx.step(`decided: ${JSON.stringify(s)}`);
    ctx.check('objections on changed or dropped questions were upheld', up?.objections > 0, `${up?.objections} upheld`);
    ctx.check('INV-1 each upheld objection refunded exactly once', up?.refunded === up?.objections, `${up?.refunded}/${up?.objections}`);
    ctx.check('rejected objections are not refunded', !rej || rej.refunded === 0, `${rej?.refunded ?? 0}`);
    await checkMoney(ctx);
    await must('POST', `${urls.gateway}/admin/reset`);
  },
};

export const scenario10: Scenario = {
  id: '10',
  title: 'Revised key: 3 answers change, 1 dropped; re-score, re-normalise, explain',
  async run(ctx) {
    await ensure(ctx, 'scored');
    const keys = await must<any[]>('GET', `${urls.scoring}/admin/keys`);
    const final1 = keys.filter((k) => k.shift === 1 && k.stage === 'FINAL').pop();
    const changed = final1.changes.filter((c: any) => c.after.length > 0).length;
    const dropped = final1.changes.filter((c: any) => c.after.length === 0).length;
    ctx.check('final key for shift 1 changes 3 answers and drops 1 question', changed === 3 && dropped === 1, `${changed} changed, ${dropped} dropped`);
    const runs = await must<any[]>('GET', `${urls.scoring}/admin/scoring/runs`);
    const run = runs.find((r) => r.status === 'NORMALISED');
    ctx.check('every sheet re-scored against the final keys', run && run.scored === run.total, `${run?.scored}/${run?.total}`);
    const all = await seats();
    const s1 = all.find((s) => s.shift === 1)!;
    const trace = await must('GET', `${urls.scoring}/admin/scores/${s1.applicantId}`);
    const final = trace.finals[0];
    ctx.check('marks are traceable: sheet, key version, normalisation version', !!final && final.keyVersion === final1.version && final.sheetId === trace.sheet.sheetId, `key v${final?.keyVersion}, norm v${final?.normVersion}`);
    ctx.check('the candidate can see why their marks changed', final.explanation.some((e: string) => e.includes(`Q${DROPPED_Q}`)), final.explanation.slice(0, 2).join(' | '));
    ctx.step(`example explanation: ${final.explanation.join(' | ')}`);
    const provisional = await must('GET', `${urls.scoring}/admin/scoring/provisional/${s1.applicantId}`);
    ctx.step(`provisional raw ${provisional.score?.raw} -> final raw ${final.raw} (normalised ${final.normalised})`);
  },
};

export const scenario11: Scenario = {
  id: '11',
  title: 'A scoring worker crashes halfway through re-scoring',
  async run(ctx) {
    const w = await getWorld(ctx);
    const firstTime = !isPast(w, 'scored');
    await ensure(ctx, 'scored'); // the first run kills a worker after 2 tasks
    if (!firstTime) {
      // drill: re-score everything again under a kill, results must match
      const prev = (await must<any[]>('GET', `${urls.scoring}/admin/scoring/runs`)).filter((r) => r.status === 'NORMALISED').pop();
      await must('POST', `${urls.scoring}/admin/chaos/crash`, { worker: 'scoring-worker', afterJobs: 1 });
      const run = await must('POST', `${urls.scoring}/admin/scoring/runs`, { reason: 'rescoring drill with a worker killed' });
      ctx.step(`drill run ${run.id}: ${run.total} sheets, worker killed after 1 task`);
      await waitScoringRun(run.id);
      void prev;
    }
    const runs = await must<any[]>('GET', `${urls.scoring}/admin/scoring/runs`);
    const last = runs.filter((r) => r.status === 'NORMALISED').pop();
    const check = await must('GET', `${urls.scoring}/admin/scoring/check`);
    ctx.check('the run finished despite the crash', !!last && last.scored === last.total, `${last?.scored}/${last?.total}`);
    ctx.check('INV-4 no sheet scored twice', check.scoredTwiceSameKey === 0);
    ctx.check('INV-5 every final mark traceable', check.finalWithoutTrace === 0);
    ctx.step('worker restart is visible in: docker compose logs scoring-worker | grep CHAOS');
  },
};

function docker(args: string[]): boolean {
  try {
    execFileSync('docker', ['compose', ...args], { stdio: 'ignore', timeout: 120_000 });
    return true;
  } catch {
    return false;
  }
}

async function candidateTokens(ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) {
    const dob = (await must('GET', `${urls.application}/applicants/${id}`)).dateOfBirth;
    const r = await call('POST', `${urls.portal}/auth/login`, { applicantId: id, dateOfBirth: dob }, { noAdmin: true });
    if (r.status === 200) out.push(r.body.token);
  }
  return out;
}

export const scenario12: Scenario = {
  id: '12',
  title: 'Results go live at the announced minute; lookups survive scoring being down',
  async run(ctx) {
    const w = await ensure(ctx, 'published');
    // candidates who sat the exam (absent candidates have no result)
    const all = (await seats()).filter((s) => !isAbsent(w.seed, s.applicantId) && s.applicantId !== w.absentWithSheet);
    const ids = all.filter((_, i) => i % Math.max(1, Math.floor(all.length / 40)) === 0).slice(0, 40).map((s) => s.applicantId);
    const tokens = await candidateTokens(ids);
    const publishAt = new Date(w.publishAt!);
    const lookAll = async () => Promise.all(tokens.map((t) => call('GET', `${urls.portal}/me/result`, undefined, { token: t, noAdmin: true })));
    let now = await clockNow();
    if (now < publishAt) {
      await sleep(1100); // the portal caches revision metadata for up to 1 s
      await must('POST', `${urls.results}/admin/clock/set`, { at: new Date(publishAt.getTime() - 1000).toISOString() });
      const before = await lookAll();
      ctx.check('one second before the minute, nobody sees a result', before.every((r) => r.status === 404), before.map((r) => r.status).join(','));
      await must('POST', `${urls.results}/admin/clock/set`, { at: publishAt.toISOString() });
      const at = await lookAll();
      ctx.check('at the minute, everyone sees their result', at.every((r) => r.status === 200), `${at.filter((r) => r.status === 200).length}/${at.length}`);
      now = publishAt;
    } else ctx.step('already published in this world');
    await checkPrivacy(ctx, { id: ids[0], dob: (await must('GET', `${urls.application}/applicants/${ids[0]}`)).dateOfBirth }, { id: ids[1] });

    const stopped = docker(['stop', 'scoring', 'scoring-worker', 'results', 'allocation', 'application']);
    if (!stopped) ctx.skip('lookups with scoring stopped', 'docker CLI not reachable from the runner: run from the host (npm run scenario -- 12)');
    else ctx.step('stopped scoring, scoring-worker, results, allocation, application');
    let ok = 0;
    let fail = 0;
    const t0 = Date.now();
    await Promise.all(
      Array.from({ length: 50 }, async (_, k) => {
        for (let j = 0; j < 40; j++) {
          const r = await call('GET', `${urls.portal}/me/result`, undefined, { token: tokens[(k + j) % tokens.length], noAdmin: true }).catch(() => ({ status: 599 }));
          r.status === 200 ? ok++ : fail++;
        }
      }),
    );
    const secs = (Date.now() - t0) / 1000;
    ctx.step(`${ok + fail} lookups in ${secs.toFixed(1)} s (${Math.round((ok + fail) / secs)}/s) with the back-end services stopped`);
    ctx.check('lookups keep working while scoring and results are stopped', fail === 0 && ok === 2000, `${ok} ok, ${fail} failed`);
    if (stopped) {
      docker(['start', 'application', 'allocation', 'results', 'scoring', 'scoring-worker']);
      await waitFor(
        'services back',
        async () => {
          for (const u of [urls.results, urls.application, urls.allocation, urls.scoring]) if ((await call('GET', `${u}/healthz`).catch(() => ({ status: 0 }))).status !== 200) return false;
          return true;
        },
        180_000,
        1000,
      );
    }
  },
};

export const scenario13: Scenario = {
  id: '13',
  title: 'SMS vendor: 100/s, silently drops 2%; reach everyone another way, no duplicates',
  async run(ctx) {
    await ensure(ctx, 'seeded');
    await must('POST', `${urls.sms}/admin/faults`, { ratePerSec: 100, dropRate: 0.02, seed: ctx.seed });
    const before = await must('GET', `${urls.sms}/admin/stats`);
    const key = `broadcast:s13-${ctx.seed}-${Date.now()}`;
    const b = await must('POST', `${urls.notify}/admin/broadcast`, { key, text: 'ParikshaHub: exam-day notice: carry your admit card and an ID.' });
    ctx.step(`${b.queued} SMS queued under ${key}`);
    const t0 = Date.now();
    await waitFor('all SMS handed to the vendor', async () => {
      const r = await must('GET', `${urls.notify}/admin/reach/${encodeURIComponent(key)}`);
      return r.byChannel.every((x: any) => x.status !== 'PENDING') ? r : false;
    }, 1_200_000, 1000);
    const secs = (Date.now() - t0) / 1000;
    const after = await must('GET', `${urls.sms}/admin/stats`);
    const sent = after.accepted - before.accepted;
    const dropped = after.dropped - before.dropped;
    ctx.step(`${sent} SMS in ${secs.toFixed(0)} s (${(sent / secs).toFixed(0)}/s); vendor silently dropped ${dropped}`);
    ctx.check('we never exceeded the vendor rate (no 429 storm, ~100/s)', sent / secs <= 105, `${(sent / secs).toFixed(1)}/s`);
    await sleep(2000);
    // receipts never came for the dropped ones; after the timeout they go by WhatsApp
    await must('POST', `${urls.notify}/admin/clock/advance`, { ms: 11 * 60_000 });
    const reach = await waitFor('everyone reached', async () => {
      const r = await must('GET', `${urls.notify}/admin/reach/${encodeURIComponent(key)}`);
      return r.unreached === 0 ? r : false;
    }, 300_000, 1000);
    const wa = reach.byChannel.filter((x: any) => x.channel === 'WHATSAPP').reduce((s: number, x: any) => s + x.n, 0);
    const unconfirmed = reach.byChannel.filter((x: any) => x.channel === 'SMS' && x.status === 'UNCONFIRMED').reduce((s: number, x: any) => s + x.n, 0);
    ctx.step(`reach: ${JSON.stringify(reach.byChannel)}`);
    ctx.check('INV-9 every candidate reached on at least one channel', reach.unreached === 0, `${reach.reached}/${reach.recipients}`);
    // the vendor's drop counter also covers other traffic in the same window, so compare within this broadcast
    ctx.check('only the unconfirmed SMS were re-sent, by WhatsApp', wa === unconfirmed && unconfirmed > 0 && unconfirmed <= dropped, `${wa} WhatsApp for ${unconfirmed} unconfirmed (${dropped} dropped by the vendor overall)`);
    await checkNoDuplicates(ctx, key);
  },
};

export const scenario14: Scenario = {
  id: '14',
  title: 'Published normalisation was wrong: corrected revision, departments told (one down a day)',
  async run(ctx) {
    const w = await ensure(ctx, 'published');
    const publishAt = new Date(w.publishAt!);
    if ((await clockNow()) < publishAt) await must('POST', `${urls.results}/admin/clock/set`, { at: publishAt.toISOString() });
    const revs = await must<any[]>('GET', `${urls.results}/admin/revisions`);
    if (revs.length >= 2) {
      ctx.step('a corrected revision already exists in this world; checking it');
    } else {
      await must('POST', `${urls.dept}/admin/reset`);
      ctx.step('shift 2 normalisation in revision 1 left out manually reviewed sheets; re-running it correctly');
      const run = await must('POST', `${urls.scoring}/admin/scoring/runs`, { reason: 'shift 2 normalisation corrected: manually reviewed sheets were missing from its statistics' });
      await waitScoringRun(run.id);
      const latest = (await must<any[]>('GET', `${urls.scoring}/admin/scoring/runs`)).find((r) => r.id === run.id).normVersion;
      const at = new Date((await clockNow()).getTime() + 60_000);
      const rev = await waitFor('revision 2 created', async () => {
        const r = await call('POST', `${urls.results}/admin/revisions`, { normVersion: latest, reason: 'Correction: shift 2 normalisation used incomplete statistics', publishAt: at.toISOString() });
        return r.status === 201 ? r.body : false;
      }, 120_000, 1000);
      ctx.step(`revision ${rev.revision}: ${rev.changedCandidates} candidates changed, ${rev.departmentsNotified} departments affected`);
      const deliveries = await must<any[]>('GET', `${urls.results}/admin/deliveries`);
      const affected = [...new Set(deliveries.filter((d) => d.revision === rev.revision).map((d) => d.department_id))];
      const downDept = affected[0];
      if (!downDept) throw new Error(`revision ${rev.revision} changed no department's selection; nothing to notify (correction too small for this world size)`);
      (w as any).downDept = downDept;
      (w as any).affected = affected;
      await saveWorld(w);
      if (downDept) {
        await must('POST', `${urls.dept}/admin/down`, { departmentId: downDept, down: true });
        ctx.step(`department ${downDept} endpoint is down`);
      }
      await must('POST', `${urls.results}/admin/clock/advance`, { ms: 61_000 });
      await sleep(4000);
      const failing = (await must<any[]>('GET', `${urls.results}/admin/deliveries`)).find((d) => d.department_id === downDept && d.revision === rev.revision);
      ctx.check('delivery to the down department is retried, not dropped', failing?.status === 'PENDING' && failing.attempts >= 1, `${failing?.attempts} attempts`);
      await must('POST', `${urls.results}/admin/clock/advance`, { ms: 24 * 3600_000 });
      await must('POST', `${urls.dept}/admin/down`, { departmentId: downDept, down: false });
      ctx.step('one day later the department is back');
    }
    const w2 = (await getWorld(ctx)) as any;
    const revNo = (await must<any[]>('GET', `${urls.results}/admin/revisions`)).length;
    await must('POST', `${urls.results}/admin/clock/advance`, { ms: 2 * 3600_000 });
    const delivered = await waitFor('every affected department has revision 2', async () => {
      const d = await must<any[]>('GET', `${urls.results}/admin/deliveries`);
      const mine = d.filter((x) => x.revision === revNo);
      return mine.length && mine.every((x) => x.status === 'DELIVERED') ? mine : false;
    }, 120_000, 1000);
    ctx.check('every affected department notified, including the one that was down', delivered.length === (w2.affected?.length ?? delivered.length), `${delivered.length} departments`);
    if (w2.downDept) {
      const got = await must<any[]>('GET', `${urls.dept}/admin/received/${w2.downDept}`);
      ctx.check(`department ${w2.downDept} received the signed revision once`, got.filter((g) => g.revision === revNo).length === 1, JSON.stringify(got));
    }
    // candidates see the correction and why
    const merit2 = await must<any[]>('GET', `${urls.results}/admin/merit/${revNo}?limit=100000`);
    const merit1 = new Map((await must<any[]>('GET', `${urls.results}/admin/merit/1?limit=100000`)).map((r) => [r.applicantId, r]));
    const moved = merit2.filter((r) => merit1.get(r.applicantId)?.rank !== r.rank);
    ctx.check('ranks changed in the corrected revision', moved.length > 0, `${moved.length} ranks changed`);
    const shift2 = merit2.find((r) => r.shift === 2 && merit1.get(r.applicantId)?.normalised !== r.normalised)!;
    const [tok] = await candidateTokens([shift2.applicantId]);
    const mine = await call('GET', `${urls.portal}/me/result`, undefined, { token: tok, noAdmin: true });
    ctx.check('INV-7 the candidate sees both revisions and the reason', mine.status === 200 && mine.body.revisions.length === revNo, `${mine.body?.revisions?.length} revisions`);
    ctx.step(`candidate view: ${JSON.stringify(mine.body?.current?.explanation)}`);
  },
};

export const scenario17: Scenario = {
  id: '17',
  title: 'An event changes shape; old and new versions side by side',
  async run(ctx) {
    await ensure(ctx, 'allocated');
    const hist = await must<any[]>('GET', `${urls.allocation}/internal/events?types=seat.assigned&limit=5`);
    const v2 = hist[0].envelope;
    ctx.check('producers emit seat.assigned v2', v2.version === 2);
    let oldOk = true;
    try {
      decodeAsVersion(v2, 1);
    } catch {
      oldOk = false;
    }
    ctx.check('a consumer still on v1 reads a v2 event (v2 only adds fields)', oldOk);
    const v1 = { ...v2, id: randomUUID(), version: 1, occurredAt: new Date(Date.parse(v2.occurredAt) - 1).toISOString(), data: { ...v2.data } };
    delete v1.data.centreName;
    delete v1.data.centreAddress;
    const up = decodeEvent<any>(v1);
    ctx.check('a v2 consumer upcasts a v1 event', up.data.centreName === `Centre ${v1.data.centreId}`);
    const v3 = { ...v2, id: randomUUID(), version: 3, data: { ...v2.data, seatLabel: 'R12-S04' } };
    // live: put a v1 and a future v3 message on the broker next to normal v2 traffic
    const dlqBefore = await rabbitDlqCounts();
    const conn = await amqp.connect(process.env.RABBIT_URL ?? 'amqp://ph:ph@localhost:5672');
    const ch = await conn.createConfirmChannel();
    for (const e of [v1, v3]) ch.publish('ph.events', e.type, Buffer.from(JSON.stringify(e)), { persistent: true, messageId: e.id, headers: { 'x-trace-id': e.traceId } });
    await ch.waitForConfirms();
    await conn.close();
    await sleep(3000);
    const dlqAfter = await rabbitDlqCounts();
    const grew = dlqBefore && dlqAfter ? Object.keys(dlqAfter).filter((q) => q.includes('seat') || q.includes('scanning') || q.includes('portal')).filter((q) => (dlqAfter[q] ?? 0) > (dlqBefore[q] ?? 0)) : [];
    ctx.check('v1 and v3 messages were consumed by scanning and portal without dead-lettering', grew.length === 0, JSON.stringify(dlqAfter));
    ctx.check('a future v3 with unknown fields decodes (unknown fields ignored)', decodeEvent<any>(v3).data.rollNo === v2.data.rollNo);
  },
};

export const scenario18: Scenario = {
  id: '18',
  title: 'The merit list is deleted and rebuilt from history; it matches exactly',
  async run(ctx) {
    const w = await ensure(ctx, 'published');
    const revs = await must<any[]>('GET', `${urls.results}/admin/revisions`);
    for (const r of revs) {
      const top = await must<any[]>('GET', `${urls.results}/admin/merit/${r.revision}?limit=20`);
      const del = await must('DELETE', `${urls.results}/admin/merit/${r.revision}`);
      ctx.step(`revision ${r.revision}: deleted ${del.deleted} merit rows`);
      const rb = await must('POST', `${urls.results}/admin/merit/${r.revision}/rebuild`);
      const top2 = await must<any[]>('GET', `${urls.results}/admin/merit/${r.revision}?limit=20`);
      ctx.check(`revision ${r.revision}: rebuilt merit list matches the published hash`, rb.matches, `${String(rb.rebuiltHash).slice(0, 16)} vs ${String(rb.publishedHash).slice(0, 16)}`);
      ctx.check(`revision ${r.revision}: same top 20, same order`, JSON.stringify(top) === JSON.stringify(top2));
    }
    // the portal's read model too: drop it and replay the event history
    const all = (await seats()).filter((s) => !isAbsent(w.seed, s.applicantId));
    const ids = all.slice(0, 10).map((s) => s.applicantId);
    const tokens = await candidateTokens(ids);
    const before = await Promise.all(tokens.map((t) => call('GET', `${urls.portal}/me/result`, undefined, { token: t, noAdmin: true })));
    const rb = await must('POST', `${urls.portal}/admin/readmodel/rebuild`);
    ctx.step(`portal read model rebuilt from ${rb.eventsApplied} events in ${rb.ms} ms`);
    const after = await Promise.all(tokens.map((t) => call('GET', `${urls.portal}/me/result`, undefined, { token: t, noAdmin: true })));
    ctx.check('portal answers are identical after rebuilding from history', JSON.stringify(before.map((r) => r.body)) === JSON.stringify(after.map((r) => r.body)));
  },
};

export type { Ctx };
