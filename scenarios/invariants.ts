import { call, must, urls, waitFor, type Ctx } from './lib';

/**
 * Invariant checks, read through each service's own admin API (never its
 * database), the way an outside reviewer would. checkAll() runs after every
 * scenario.
 */

/** #1 globally: gateway money per applicant equals what our records say. */
export async function checkMoney(ctx: Ctx): Promise<void> {
  const expected = await waitFor(
    'no money in flight',
    async () => {
      const rows = await must<any[]>('GET', `${urls.application}/admin/money/expected`);
      return rows.every((r) => r.in_flight === 0) ? rows : false;
    },
    60_000,
    1000,
  ).catch(async () => must<any[]>('GET', `${urls.application}/admin/money/expected`));
  const ledger = await must('GET', `${urls.gateway}/admin/ledger`);
  const wrong = expected.filter((r) => (ledger.net[r.applicant_id] ?? 0) !== r.expected);
  const twicePaid = expected.filter((r) => r.fee_paid_orders > 1);
  ctx.check('INV-1 gateway money matches records for every applicant', wrong.length === 0, `${expected.length} applicants, ${wrong.length} mismatched`);
  ctx.check('INV-1 nobody has two paid exam-fee orders', twicePaid.length === 0, `${twicePaid.length}`);
  ctx.check('INV-1 no gateway order refunded more than once', ledger.ordersRefundedMoreThanOnce === 0, `${ledger.ordersRefundedMoreThanOnce}`);
}

/** #2, #3 and accessibility. */
export async function checkSeats(ctx: Ctx): Promise<void> {
  const c = await must('GET', `${urls.allocation}/admin/allocation/check`);
  ctx.check('INV-2 no centre/shift over capacity', c.overfilled.length === 0, `${c.overfilled.length} overfilled`);
  ctx.check('INV-3 nobody holds two seats', c.multiSeat === 0, `${c.multiSeat}`);
  ctx.check('accessibility: every ground-floor need met', c.accessViolations === 0, `${c.needs_ground} need it, ${c.accessViolations} violations`);
  ctx.check('nobody seated in a cancelled centre', c.seatedInCancelledCentre === 0, `${c.seatedInCancelledCentre}`);
}

/** #4 and #5. */
export async function checkSheets(ctx: Ctx): Promise<void> {
  const s = await must('GET', `${urls.scanning}/admin/scanning/summary`);
  ctx.check('INV-4 no uploaded image lost', s.uploads.lost === 0, `${s.uploads.upload_parts} parts, ${s.uploads.distinct_images} images, ${s.uploads.sheet_rows} sheets`);
  const sc = await must('GET', `${urls.scoring}/admin/scoring/check`);
  ctx.check('INV-4 no sheet scored twice against the same key', sc.scoredTwiceSameKey === 0, `${sc.scoredTwiceSameKey}`);
  ctx.check('INV-5 every final mark traces to sheet, key version and norm version', sc.finalWithoutTrace === 0, `${sc.finalWithoutTrace} untraceable`);
}

/** #8: every replaced card is invalid in the public QR check. */
export async function checkRevokedCards(ctx: Ctx, limit = 300): Promise<void> {
  const revoked = await must<any[]>('GET', `${urls.allocation}/admin/admit-cards-revoked?limit=${limit}`);
  let bad = 0;
  for (const r of revoked) {
    const v = await call('GET', `${urls.portal}/verify/card/${r.cardId}`, undefined, { noAdmin: true });
    if (v.body?.valid !== false) bad++;
  }
  ctx.check('INV-8 every replaced admit card shows INVALID in its QR check', bad === 0, `${revoked.length} checked, ${bad} still valid`);
}

/** #7: revisions are numbered, each with a reason. */
export async function checkRevisions(ctx: Ctx): Promise<void> {
  const revs = await must<any[]>('GET', `${urls.results}/admin/revisions`);
  const okNumbers = revs.every((r, i) => r.revision === i + 1);
  ctx.check('INV-7 revisions numbered 1..n, each with a reason', okNumbers && revs.every((r) => r.reason?.length > 2), `${revs.length} revisions`);
}

/** #9 for a notification key: never twice on one channel. */
export async function checkNoDuplicates(ctx: Ctx, key: string): Promise<any> {
  const r = await must('GET', `${urls.notify}/admin/reach/${encodeURIComponent(key)}`);
  ctx.check(`INV-9 ${key}: nobody notified twice on the same channel`, r.duplicatesOnSameChannel === 0, `${r.duplicatesOnSameChannel}`);
  return r;
}

/** #10: a candidate cannot read another candidate's data. */
export async function checkPrivacy(ctx: Ctx, a: { id: string; dob: string }, b: { id: string }): Promise<void> {
  const login = await call('POST', `${urls.portal}/auth/login`, { applicantId: a.id, dateOfBirth: a.dob }, { noAdmin: true });
  if (login.status !== 200) return ctx.check('INV-10 candidate login works', false, JSON.stringify(login.body));
  const token = login.body.token;
  const other = await call('GET', `${urls.application}/applicants/${b.id}`, undefined, { token, noAdmin: true });
  const wrongDob = await call('POST', `${urls.portal}/auth/login`, { applicantId: b.id, dateOfBirth: '1900-01-01' }, { noAdmin: true });
  const adminAsCandidate = await call('GET', `${urls.allocation}/admin/allocation/check`, undefined, { token, noAdmin: true });
  ctx.check('INV-10 candidate cannot read another applicant', other.status === 403, `status ${other.status}`);
  ctx.check('INV-10 cannot log in as someone else without their date of birth', wrongDob.status === 401, `status ${wrongDob.status}`);
  ctx.check('INV-10 candidate token cannot use operator APIs', adminAsCandidate.status === 401, `status ${adminAsCandidate.status}`);
  const history = await call('GET', `${urls.application}/internal/events?limit=1`, undefined, { token, noAdmin: true });
  ctx.check('INV-10 event history (personal data) is closed to candidates', history.status === 401, `status ${history.status}`);
  const pdf = await call('GET', `${urls.allocation}/internal/admit-cards/x/pdf`, undefined, { token, noAdmin: true });
  ctx.check('INV-10 another candidate\'s admit card cannot be fetched directly', pdf.status === 401, `status ${pdf.status}`);
}

/** Runs every check that applies to the current state. */
export async function checkAll(ctx: Ctx, stages: string[]): Promise<void> {
  await checkMoney(ctx);
  if (stages.includes('allocated')) await checkSeats(ctx);
  if (stages.includes('released')) await checkRevokedCards(ctx, 100);
  if (stages.includes('examHeld')) await checkSheets(ctx);
  if (stages.includes('published')) await checkRevisions(ctx);
  const dlq = await rabbitDlqCounts();
  if (dlq) ctx.check('no messages stuck in dead-letter queues (except deliberately poisoned)', Object.entries(dlq).every(([q, n]) => n === 0 || q.startsWith('scan.read')), JSON.stringify(dlq));
}

export async function rabbitDlqCounts(): Promise<Record<string, number> | null> {
  try {
    // credentials may be in the URL (cloud); fetch refuses URLs with credentials, so move them to a header
    const u = new URL(urls.rabbitApi);
    const auth = `${decodeURIComponent(u.username || 'ph')}:${decodeURIComponent(u.password || 'ph')}`;
    u.username = '';
    u.password = '';
    const res = await fetch(`${u.origin}/api/queues`, { headers: { authorization: `Basic ${Buffer.from(auth).toString('base64')}` }, signal: AbortSignal.timeout(5000) });
    const qs = (await res.json()) as { name: string; messages: number }[];
    return Object.fromEntries(qs.filter((q) => q.name.endsWith('.dlq')).map((q) => [q.name, q.messages]));
  } catch {
    return null;
  }
}
