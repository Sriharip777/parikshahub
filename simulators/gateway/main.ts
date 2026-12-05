import { randomUUID } from 'node:crypto';
import { redisClient } from '../../packages/core/redis';
import { env, envInt } from '../../packages/core/config';
import { createApp, hmacSign, listen } from '../../packages/core/http';
import { logger } from '../../packages/core/logger';

/**
 * Payment gateway simulator. In-memory on purpose: it stands in for a third
 * party, and the platform must not depend on its internals.
 *
 * Fault switches (POST /admin/faults):
 *   createDelayMs     respond to POST /orders only after this long (order is
 *                     still created and paid: models "timed out but charged")
 *   createDelayCount  how many create calls get the delay (then normal)
 *   callbackCount     how many success callbacks to send (duplicates)
 *   holdLastCallback  keep the last callback until POST /admin/release-held
 *                     ("arrives an hour late")
 *   statusLagMs       status query keeps saying PENDING this long after the
 *                     payment succeeded (callback and status disagree)
 *   payDelayMs        how long after create the customer completes payment
 *   failPayment       payment fails instead of succeeding
 */
interface Faults {
  createDelayMs: number;
  createDelayCount: number;
  callbackCount: number;
  holdLastCallback: boolean;
  statusLagMs: number;
  payDelayMs: number;
  failPayment: boolean;
}
const defaults: Faults = {
  createDelayMs: 0,
  createDelayCount: 0,
  callbackCount: 1,
  holdLastCallback: false,
  statusLagMs: 0,
  payDelayMs: 300,
  failPayment: false,
};
let faults: Faults = { ...defaults };

interface GwOrder {
  gatewayOrderId: string;
  merchantOrderId: string;
  customerRef: string;
  amountPaise: number;
  callbackUrl: string;
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
  settledAt?: number;
}
const orders = new Map<string, GwOrder>(); // by merchantOrderId
const charges: { gatewayOrderId: string; customerRef: string; amountPaise: number; at: string }[] = [];
const refunds = new Map<string, { refundId: string; gatewayOrderId: string; customerRef: string; amountPaise: number }>();
const held: (() => Promise<void>)[] = [];

const secret = env('GATEWAY_SECRET');

/**
 * A real gateway never forgets money it moved, so the simulator keeps its
 * orders, charges and refunds in Redis and reloads them on restart.
 */
const redis = redisClient(env('REDIS_URL', 'redis://localhost:6379'));
const STATE_KEY = 'sim:gateway:state';
let writing: Promise<unknown> = Promise.resolve();
function persist(): Promise<unknown> {
  const snapshot = JSON.stringify({ orders: [...orders.values()], charges, refunds: [...refunds.entries()] });
  writing = writing.then(() => redis.set(STATE_KEY, snapshot)).catch((err) => logger.error({ err: String(err) }, 'gateway sim could not persist'));
  return writing;
}
async function restore(): Promise<void> {
  const raw = await redis.get(STATE_KEY);
  if (!raw) return;
  const s = JSON.parse(raw) as { orders: GwOrder[]; charges: typeof charges; refunds: [string, any][] };
  for (const o of s.orders) orders.set(o.merchantOrderId, o);
  charges.push(...s.charges);
  for (const [k, v] of s.refunds) refunds.set(k, v);
  // payments that were in progress when we stopped complete now
  for (const o of orders.values()) if (o.status === 'PENDING') settle(o);
  logger.info({ orders: orders.size, charges: charges.length, refunds: refunds.size }, 'gateway sim state restored');
}

async function sendCallback(o: GwOrder): Promise<void> {
  const body = JSON.stringify({ merchantOrderId: o.merchantOrderId, gatewayOrderId: o.gatewayOrderId, status: o.status });
  try {
    const res = await fetch(o.callbackUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': hmacSign(secret, body) },
      body,
      signal: AbortSignal.timeout(5000),
    });
    logger.info({ merchantOrderId: o.merchantOrderId, status: res.status }, 'callback delivered');
  } catch (err) {
    logger.warn({ err: String(err), merchantOrderId: o.merchantOrderId }, 'callback failed');
  }
}

function settle(o: GwOrder): void {
  const f = faults;
  o.status = f.failPayment ? 'FAILED' : 'SUCCESS';
  o.settledAt = Date.now();
  if (o.status === 'SUCCESS') {
    charges.push({ gatewayOrderId: o.gatewayOrderId, customerRef: o.customerRef, amountPaise: o.amountPaise, at: new Date().toISOString() });
  }
  void persist();
  for (let i = 0; i < f.callbackCount; i++) {
    const isLast = i === f.callbackCount - 1;
    if (isLast && f.holdLastCallback) held.push(() => sendCallback(o));
    else setTimeout(() => void sendCallback(o), 50 * i);
  }
}

const app = createApp();

app.post('/orders', async (req, res) => {
  const { merchantOrderId, amountPaise, customerRef, callbackUrl } = req.body ?? {};
  let o = orders.get(merchantOrderId);
  if (!o) {
    o = { gatewayOrderId: `gw_${randomUUID()}`, merchantOrderId, customerRef, amountPaise, callbackUrl, status: 'PENDING' };
    orders.set(merchantOrderId, o);
    await persist(); // the order exists before we answer
    const created = o;
    setTimeout(() => settle(created), faults.payDelayMs);
  }
  if (faults.createDelayCount > 0) {
    faults.createDelayCount--;
    await new Promise((r) => setTimeout(r, faults.createDelayMs));
  }
  res.json({ gatewayOrderId: o.gatewayOrderId, status: 'PENDING' });
});

app.get('/orders/by-merchant/:id', (req, res) => {
  const o = orders.get(req.params.id);
  if (!o) return void res.status(404).json({ error: 'not found' });
  let status = o.status;
  if (status === 'SUCCESS' && o.settledAt && Date.now() - o.settledAt < faults.statusLagMs) status = 'PENDING';
  res.json({ gatewayOrderId: o.gatewayOrderId, merchantOrderId: o.merchantOrderId, status, amountPaise: o.amountPaise });
});

app.post('/refunds', async (req, res) => {
  const { gatewayOrderId, amountPaise, idempotencyKey } = req.body ?? {};
  const existing = refunds.get(idempotencyKey);
  if (existing) return void res.json(existing);
  const o = [...orders.values()].find((x) => x.gatewayOrderId === gatewayOrderId);
  if (!o || o.status !== 'SUCCESS') return void res.status(422).json({ error: 'order not refundable' });
  const r = { refundId: `rf_${randomUUID()}`, gatewayOrderId, customerRef: o.customerRef, amountPaise };
  refunds.set(idempotencyKey, r);
  await persist();
  res.json(r);
});

// ---- admin ----
app.post('/admin/faults', (req, res) => {
  faults = { ...faults, ...req.body };
  res.json(faults);
});
app.post('/admin/reset', (_req, res) => {
  faults = { ...defaults };
  held.length = 0;
  res.json(faults);
});
app.post('/admin/release-held', async (_req, res) => {
  const batch = held.splice(0);
  for (const send of batch) await send();
  res.json({ released: batch.length });
});
/** Money actually moved, per customer. Used by invariant checks. */
app.get('/admin/ledger/:customerRef', (req, res) => {
  const c = charges.filter((x) => x.customerRef === req.params.customerRef);
  const r = [...refunds.values()].filter((x) => x.customerRef === req.params.customerRef);
  const net = c.reduce((s, x) => s + x.amountPaise, 0) - r.reduce((s, x) => s + x.amountPaise, 0);
  res.json({ charges: c, refunds: r, netPaise: net });
});

/** Net money per customer across every order (invariant 1, global check). */
app.get('/admin/ledger', (_req, res) => {
  const net: Record<string, number> = {};
  for (const c of charges) net[c.customerRef] = (net[c.customerRef] ?? 0) + c.amountPaise;
  for (const r of refunds.values()) net[r.customerRef] = (net[r.customerRef] ?? 0) - r.amountPaise;
  const refundsPerOrder: Record<string, number> = {};
  for (const r of refunds.values()) refundsPerOrder[r.gatewayOrderId] = (refundsPerOrder[r.gatewayOrderId] ?? 0) + 1;
  res.json({ net, ordersRefundedMoreThanOnce: Object.values(refundsPerOrder).filter((n) => n > 1).length, charges: charges.length, refunds: refunds.size });
});

restore()
  .catch((err) => logger.error({ err: String(err) }, 'gateway sim restore failed'))
  .finally(() => listen(app, envInt('PORT', 4001)));
