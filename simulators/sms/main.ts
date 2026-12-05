import { randomUUID } from 'node:crypto';
import { env, envInt } from '../../packages/core/config';
import { createApp, hmacSign, listen } from '../../packages/core/http';
import { logger } from '../../packages/core/logger';

/**
 * Messaging vendor simulator, used for both the SMS vendor and the WhatsApp
 * vendor (CHANNEL env). Defaults follow the brief:
 *   SMS:      100 msg/s, silently drops ~2% (accepts, never delivers, no receipt)
 *   WhatsApp: reliable, receipts arrive late
 * Faults (POST /admin/faults): ratePerSec, dropRate, receiptDelayMs, seed, down
 * Dedupes on clientRef: the same reference is one message, never resent.
 */
const channel = env('CHANNEL', 'sms');
const receiptUrl = process.env.RECEIPT_URL;
const vendorSecret = env('VENDOR_SECRET', 'dev-vendor-secret');
let faults = {
  ratePerSec: envInt('RATE_PER_SEC', channel === 'sms' ? 100 : 300),
  dropRate: Number(process.env.DROP_RATE ?? (channel === 'sms' ? 0.02 : 0)),
  receiptDelayMs: envInt('RECEIPT_DELAY_MS', channel === 'sms' ? 200 : 3000),
  seed: 1,
  down: false,
};
let rng = mulberry32(faults.seed);
const byRef = new Map<string, { messageId: string; to: string; text: string; delivered: boolean; at: string; clientRef: string }>();
let windowStart = 0;
let windowCount = 0;

function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function sendReceipt(clientRef: string) {
  if (!receiptUrl) return;
  const body = JSON.stringify({ clientRef, status: 'DELIVERED' });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await fetch(receiptUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': hmacSign(vendorSecret, body) }, body, signal: AbortSignal.timeout(5000) });
      if (r.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
  logger.warn({ clientRef }, 'receipt could not be delivered');
}

const app = createApp();

app.post('/messages', (req, res) => {
  if (faults.down) return void res.status(503).json({ error: 'vendor down' });
  const { to, text, clientRef } = req.body ?? {};
  const existing = byRef.get(clientRef);
  if (existing) return void res.json({ messageId: existing.messageId, duplicate: true });
  const now = Date.now();
  if (now - windowStart >= 1000) {
    windowStart = now;
    windowCount = 0;
  }
  if (++windowCount > faults.ratePerSec) return void res.status(429).json({ error: 'rate limited' });
  const msg = { messageId: `${channel}_${randomUUID()}`, to, text, clientRef, delivered: rng() >= faults.dropRate, at: new Date().toISOString() };
  byRef.set(clientRef, msg);
  if (msg.delivered) setTimeout(() => void sendReceipt(clientRef), faults.receiptDelayMs);
  res.json({ messageId: msg.messageId });
});

app.post('/admin/faults', (req, res) => {
  faults = { ...faults, ...req.body };
  rng = mulberry32(faults.seed);
  res.json(faults);
});
app.get('/admin/messages', (req, res) => {
  const to = String(req.query.to ?? '');
  res.json([...byRef.values()].filter((m) => m.to === to));
});
app.get('/admin/stats', (_req, res) => {
  const all = [...byRef.values()];
  res.json({ channel, accepted: all.length, delivered: all.filter((m) => m.delivered).length, dropped: all.filter((m) => !m.delivered).length, faults });
});

listen(app, envInt('PORT', 4002));
