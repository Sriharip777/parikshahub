import { call, must, sleep, urls, waitFor, type Scenario } from './lib';

/**
 * Scenario 1: an applicant pays. The gateway times out, then sends the
 * success callback twice, one of them an hour late. Along the way the
 * applicant presses "pay" again, five times at once, and the status query
 * lags behind the callback.
 */
export const scenario1: Scenario = {
  id: '1',
  title: 'Payment: gateway timeout, duplicate callback, one an hour late',
  async run(ctx) {
    await must('POST', `${urls.gateway}/admin/reset`);
    await must('POST', `${urls.gateway}/admin/faults`, {
      createDelayMs: 4000, // our client gives up after 2s
      createDelayCount: 1,
      callbackCount: 2,
      holdLastCallback: true,
      statusLagMs: 1500, // callback says paid, status query still says pending
      payDelayMs: 300,
    });
    ctx.step('gateway faults: create times out, 2 callbacks, last one held, status lags');

    const phone = ctx.phone();
    const app = await must('POST', `${urls.application}/applicants`, { name: `Candidate ${ctx.seed}`, phone, dateOfBirth: '2000-01-15', districtPrefs: [1, 2, 3] });
    const applicantId: string = app.id;
    ctx.step(`applicant ${applicantId} created`);

    const first = await call('POST', `${urls.application}/applicants/${applicantId}/fee/pay`);
    ctx.step(`first pay call -> ${first.status} ${JSON.stringify(first.body)}`);
    ctx.check('timed-out pay call answers "confirming", not an error', first.status === 202, `status=${first.status}`);

    const retries = await Promise.all(Array.from({ length: 5 }, () => call('POST', `${urls.application}/applicants/${applicantId}/fee/pay`)));
    const orderIds = new Set(retries.map((r) => r.body.orderId).filter(Boolean));
    orderIds.add(first.body.orderId);
    ctx.step(`5 concurrent retries -> ${retries.map((r) => r.status).join(',')}`);
    ctx.check('retries reuse the same fee order', orderIds.size === 1, `distinct orders=${orderIds.size}`);

    await waitFor('fee PAID', async () => (await call('GET', `${urls.application}/applicants/${applicantId}`)).body.feeStatus === 'PAID', 30_000);
    ctx.step('fee confirmed through callback + status query');

    await must('POST', `${urls.application}/admin/clock/advance`, { ms: 60 * 60 * 1000 });
    const released = await must('POST', `${urls.gateway}/admin/release-held`);
    ctx.step(`clock +1h, released ${released.released} late callback(s)`);
    await must('POST', `${urls.application}/admin/reconcile`);

    await waitFor('receipt sent', async () => (await must<any[]>('GET', `${urls.notify}/admin/notifications?candidateId=${applicantId}`)).some((x) => x.status !== 'PENDING'), 30_000);
    await sleep(1500);

    const ledger = await must('GET', `${urls.gateway}/admin/ledger/${applicantId}`);
    const fee = await must('GET', `${urls.application}/admin/applicants/${applicantId}/fee`);
    const paid = fee.orders.filter((o: any) => o.status === 'PAID');
    const feePaid = fee.events.filter((e: any) => e.type === 'fee.paid');
    ctx.check('INV-1 exactly Rs 500 taken at the gateway', ledger.netPaise === 500_00, `netPaise=${ledger.netPaise}`);
    ctx.check('INV-1 exactly one PAID fee order', paid.length === 1, `paid=${paid.length}`);
    ctx.check('applicant fee status is PAID', fee.applicant.feeStatus === 'PAID');
    ctx.check('exactly one fee.paid event announced', feePaid.length === 1, `events=${feePaid.length}`);
    ctx.check('state and events agree (every outbox row published)', fee.events.every((e: any) => e.publishedAt), `${fee.events.length} events`);
    const n = await must<any[]>('GET', `${urls.notify}/admin/notifications?candidateId=${applicantId}`);
    const receipts = n.filter((x) => x.notificationKey.startsWith('fee-receipt:') && x.channel === 'SMS');
    ctx.check('INV-9 one fee receipt on SMS', receipts.length === 1, `rows=${receipts.length}`);
    const msgs = await must<any[]>('GET', `${urls.sms}/admin/messages?to=${phone}`);
    ctx.check('INV-9 the SMS vendor got the receipt once', msgs.filter((m) => m.text.includes('fee of')).length === 1, `${msgs.length}`);
    await must('POST', `${urls.gateway}/admin/reset`);
  },
};
