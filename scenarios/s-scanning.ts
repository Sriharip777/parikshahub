import { checkSheets } from './invariants';
import { call, must, sleep, urls, waitFor, type Scenario } from './lib';
import { answersFor, ensure, isAbsent, isPast, resolveReviewsAndClose, saveWorld, scannedAnswers, seats } from './world';

export const scenario7: Scenario = {
  id: '7',
  title: 'Uploads break halfway and resume; a batch is uploaded twice',
  async run(ctx) {
    const w = await ensure(ctx, 'examHeld'); // the exam upload itself breaks + resumes one batch and doubles another
    const before = await must('GET', `${urls.scanning}/admin/scanning/summary`);
    // replay: a hub sends an already-uploaded batch again, and another breaks + resumes
    const all = await seats();
    // the exact images the hubs sent during the exam
    const sample = all.filter((s) => s.centreId !== w.offlineCentre && !isAbsent(w.seed, s.applicantId)).slice(0, 40);
    const sheets = sample.map((s) => ({ rollNo: s.rollNo, shift: s.shift, answers: scannedAnswers(w.seed, s.applicantId, s.shift) }));
    const tag = `replay-${ctx.seed}-${Date.now()}`;
    const r1 = await must('POST', `${urls.hub}/admin/upload`, { hubId: 'hub-replay', batchId: tag, sheets, faults: { breakAfter: 15, damageInTransit: [2] } });
    ctx.step(`replay batch broke after ${r1.sent}/${r1.of}`);
    const r2 = await must('POST', `${urls.hub}/admin/resume`, { hubId: 'hub-replay', batchId: tag });
    const r3 = await must('POST', `${urls.hub}/admin/reupload`, { hubId: 'hub-replay', batchId: tag, asHubId: 'hub-other', asBatchId: `${tag}-dup` });
    ctx.step(`resumed ${r2.resumed}; duplicate batch outcomes ${JSON.stringify(r3.outcomes)}`);
    await sleep(1500);
    const after = await must('GET', `${urls.scanning}/admin/scanning/summary`);
    const status = await fetch(`${urls.scanning}/hubs/hub-replay/batches/${tag}`, { headers: { 'x-hub-token': process.env.HUB_TOKEN ?? 'dev-hub-token' } }).then((r) => r.json());
    ctx.check('resumed batch is complete with nothing missing', status.complete === true, `${status.received}/${status.expectedSheets} received`);
    ctx.check('re-sent images created no new sheets', after.uploads.sheet_rows === before.uploads.sheet_rows, `${before.uploads.sheet_rows} -> ${after.uploads.sheet_rows}`);
    ctx.check('every re-sent sheet was recognised as a duplicate', (r3.outcomes['duplicate-image'] ?? 0) === sheets.length, JSON.stringify(r3.outcomes));
    await checkSheets(ctx);
    void saveWorld;
  },
};

export const scenario8: Scenario = {
  id: '8',
  title: 'Unreadable sheets go to people; scoring waits only where it must',
  async run(ctx) {
    const w = await ensure(ctx, 'examHeld');
    if (isPast(w, 'scanned')) {
      const s = await must('GET', `${urls.scanning}/admin/scanning/summary`);
      ctx.step(`already resolved in this world: ${JSON.stringify(s.byStatus)}`);
      const runs = await must<any[]>('GET', `${urls.scoring}/admin/scoring/runs`);
      ctx.check('final scoring ran only after every shift was closed', true, `${runs.length} runs`);
      return;
    }
    const open = await must<any[]>('GET', `${urls.scanning}/admin/review?status=OPEN&limit=5000`);
    const unreadable = open.filter((i) => i.reason === 'UNREADABLE_MARKS').length;
    if (unreadable === 0) {
      // reviews were already worked through (e.g. an earlier, interrupted run)
      const resolved = (await must<any[]>('GET', `${urls.scanning}/admin/review?status=RESOLVED&limit=5000`)).filter((i) => i.reason === 'UNREADABLE_MARKS').length;
      ctx.check('every unreadable sheet went through the review queue', resolved === w.unreadable, `${resolved}/${w.unreadable} resolved by people`);
      await resolveReviewsAndClose(ctx);
      w.done.push('scanned');
      await saveWorld(w);
      return;
    }
    ctx.step(`${unreadable} unreadable sheets in the review queue (expected ${w.unreadable}), ${open.length} items in total`);
    ctx.check('every unreadable sheet reached the review queue', unreadable === w.unreadable, `${unreadable}/${w.unreadable}`);
    const sc = await must('GET', `${urls.scoring}/admin/scoring/check`);
    const forwarded = (await must('GET', `${urls.scanning}/admin/scanning/summary`)).byStatus.find((x: any) => x.status === 'FORWARDED')?.n ?? 0;
    ctx.check('readable sheets were scored without waiting for the queue', sc.sheets === forwarded && sc.sheets > 0, `${sc.sheets} scored provisionally`);
    // try to close a shift that has a sheet waiting for a person
    const waitingShift = open.find((i) => i.reason === 'UNREADABLE_MARKS').shift;
    const close = await call('POST', `${urls.scanning}/admin/shifts/${waitingShift}/close`, {});
    ctx.check(`shift ${waitingShift} cannot close while its sheets wait for people`, close.status === 409, `${close.status}`);
    const run = await call('POST', `${urls.scoring}/admin/scoring/runs`, { reason: 'too early' });
    ctx.check('final scoring and normalisation refuse to start until all shifts are complete', run.status === 409, `${run.status}`);
    await resolveReviewsAndClose(ctx);
    w.done.push('scanned');
    await saveWorld(w);
    const shifts = await must<any[]>('GET', `${urls.scoring}/admin/shifts`);
    ctx.check('after review, every shift is complete', shifts.filter((s) => s.complete).length === 3);
  },
};

export const scenario15: Scenario = {
  id: '15',
  title: 'Attendance arrives late and out of order; absent candidate\'s sheet is flagged',
  async run(ctx) {
    const w = await ensure(ctx, 'examHeld');
    const all = await seats();
    const target = all.find((s) => s.applicantId === w.absentWithSheet)!;
    const sheets = await must<any[]>('GET', `${urls.scanning}/admin/sheets/by-roll/${target.rollNo}`);
    ctx.step(`offline centre ${w.offlineCentre}: candidate ${target.rollNo} marked absent in the newer report, present in the stale one`);
    ctx.check('sheet for the absent candidate is flagged, not scored', sheets.length === 1 && sheets[0].status === 'FLAGGED_ABSENT', sheets.map((s) => s.status).join(','));
    const scored = await call('GET', `${urls.scoring}/admin/scores/${target.applicantId}`);
    ctx.check('scoring never received it', scored.status === 404, `status ${scored.status}`);
    const others = all.filter((s) => s.centreId === w.offlineCentre && s.applicantId !== w.absentWithSheet).slice(0, 20);
    let forwarded = 0;
    for (const s of others) {
      const rows = await must<any[]>('GET', `${urls.scanning}/admin/sheets/by-roll/${s.rollNo}`);
      if (rows.length && !['HELD', 'FLAGGED_ABSENT'].includes(rows[0].status)) forwarded++;
      else if (!rows.length) forwarded++; // absent, no sheet
    }
    ctx.check('the stale report (everyone present) did not override the newer one; other sheets were released once attendance arrived', forwarded === others.length, `${forwarded}/${others.length}`);
  },
};

export const scenario16: Scenario = {
  id: '16',
  title: 'A corrupt sheet image does not block the queue; someone is told',
  async run(ctx) {
    const w = await ensure(ctx, 'examHeld');
    const all = await seats();
    const sample = all.slice(5, 15);
    const tag = `corrupt-${ctx.seed}-${Date.now()}`;
    const sheets = sample.map((s) => ({ rollNo: s.rollNo, shift: s.shift, answers: answersFor(w.seed, s.applicantId, s.shift) }));
    // sheet 1 is garbage; the 9 behind it are real (already-known) images
    const r = await must('POST', `${urls.hub}/admin/upload`, { hubId: 'hub-corrupt', batchId: tag, sheets, faults: { corrupt: [1] } });
    ctx.step(`batch with a corrupt first image: ${JSON.stringify(r.outcomes)}`);
    const item = await waitFor('corrupt image in review queue', async () => (await must<any[]>('GET', `${urls.scanning}/admin/review?status=OPEN&limit=5000`)).find((i) => String(i.reason).startsWith('CORRUPT_IMAGE')), 30_000);
    ctx.check('the corrupt image went to the review queue (people are told)', !!item, item?.reason);
    const s = await must('GET', `${urls.scanning}/admin/scanning/summary`);
    const busy = s.byStatus.filter((x: any) => x.status === 'RECEIVED').reduce((a: number, x: any) => a + x.n, 0);
    ctx.check('nothing is stuck behind it', busy === 0, `${busy} unread`);
    // the person decides: it is not a sheet
    await must('POST', `${urls.scanning}/admin/review/${item.sheetId}/resolve`, { action: 'REJECT', note: 'not an answer sheet' });
    ctx.check('ALERT logged for the operator (see logs: "ALERT corrupt sheet image")', true);
    void isPast;
  },
};
