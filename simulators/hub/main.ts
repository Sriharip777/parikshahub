import { env, envInt } from '../../packages/core/config';
import { createApp, listen } from '../../packages/core/http';
import { logger } from '../../packages/core/logger';
import { encodeSheet, sha256, type SheetFace } from '../../packages/core/omr';

/**
 * District scanning hub simulator. Builds sheet images from the answers it is
 * given and uploads them to the scanning service over a "poor network".
 *
 * POST /admin/upload   { hubId, batchId, sheets: SheetFace[], faults }
 *   faults.breakAfter     stop after N sheets (connection drops mid-batch)
 *   faults.corrupt        sheet numbers whose image bytes are garbage
 *   faults.damageInTransit sheet numbers sent once with a wrong checksum
 * POST /admin/resume   { hubId, batchId }      ask what is missing, send it
 * POST /admin/reupload { hubId, batchId, asHubId?, asBatchId? }  send the whole
 *                       batch again (operator error: same batch twice)
 * POST /admin/attendance { centreId, shift, seq, recordedAt, entries }
 */
const scanningUrl = env('SCANNING_URL', 'http://localhost:3004');
const hubToken = env('HUB_TOKEN', 'dev-hub-token');
const batches = new Map<string, { images: Buffer[] }>();

async function put(path: string, body: unknown): Promise<{ status: number; body: any }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${scanningUrl}${path}`, {
        method: path.includes('attendance') ? 'POST' : 'PUT',
        headers: { 'content-type': 'application/json', 'x-hub-token': hubToken },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      if (res.status >= 500 && attempt < 5) throw new Error(`server ${res.status}`);
      return { status: res.status, body: text ? JSON.parse(text) : null };
    } catch (err) {
      if (attempt >= 5) throw err;
      await new Promise((r) => setTimeout(r, 200 * 2 ** attempt)); // back off
    }
  }
}

async function sendSheet(hubId: string, batchId: string, sheetNo: number, image: Buffer, damage = false): Promise<string> {
  const path = `/hubs/${hubId}/batches/${batchId}/sheets/${sheetNo}`;
  const good = { sha256: sha256(image), imageBase64: image.toString('base64') };
  if (damage) {
    const r = await put(path, { ...good, sha256: sha256(Buffer.from('x')) });
    if (r.status !== 422) logger.warn({ sheetNo }, 'damaged upload was not rejected');
  }
  const r = await put(path, good);
  if (r.status >= 300) throw new Error(`sheet ${sheetNo}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.outcome;
}

async function sendMany(hubId: string, batchId: string, nos: number[], images: Buffer[], damage: Set<number>, concurrency = 8) {
  const outcomes: Record<string, number> = {};
  let i = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (i < nos.length) {
        const no = nos[i++];
        const o = await sendSheet(hubId, batchId, no, images[no - 1], damage.has(no));
        outcomes[o] = (outcomes[o] ?? 0) + 1;
      }
    }),
  );
  return outcomes;
}

const app = createApp();

app.post('/admin/upload', async (req, res, next) => {
  try {
    const { hubId, batchId, sheets, faults = {} } = req.body as {
      hubId: string;
      batchId: string;
      sheets: SheetFace[];
      faults?: { breakAfter?: number; corrupt?: number[]; damageInTransit?: number[] };
    };
    const corrupt = new Set(faults.corrupt ?? []);
    const images = sheets.map((s, idx) => (corrupt.has(idx + 1) ? Buffer.from(`\x89PNG garbage ${hubId}-${batchId}-${idx}`) : encodeSheet(s)));
    batches.set(`${hubId}/${batchId}`, { images });
    await put(`/hubs/${hubId}/batches/${batchId}`, { expectedSheets: images.length });
    const limit = Math.min(images.length, faults.breakAfter ?? images.length);
    const nos = Array.from({ length: limit }, (_, k) => k + 1);
    const outcomes = await sendMany(hubId, batchId, nos, images, new Set(faults.damageInTransit ?? []));
    res.json({ hubId, batchId, sent: limit, of: images.length, broken: limit < images.length, outcomes });
  } catch (err) {
    next(err);
  }
});

app.post('/admin/resume', async (req, res, next) => {
  try {
    const { hubId, batchId } = req.body;
    const b = batches.get(`${hubId}/${batchId}`);
    if (!b) return void res.status(404).json({ error: 'unknown batch' });
    const status = await fetch(`${scanningUrl}/hubs/${hubId}/batches/${batchId}`, { headers: { 'x-hub-token': hubToken } }).then((r) => r.json());
    const outcomes = await sendMany(hubId, batchId, status.missing, b.images, new Set());
    res.json({ resumed: status.missing.length, outcomes });
  } catch (err) {
    next(err);
  }
});

app.post('/admin/reupload', async (req, res, next) => {
  try {
    const { hubId, batchId, asHubId, asBatchId } = req.body;
    const b = batches.get(`${hubId}/${batchId}`);
    if (!b) return void res.status(404).json({ error: 'unknown batch' });
    const h = asHubId ?? hubId;
    const id = asBatchId ?? batchId;
    await put(`/hubs/${h}/batches/${id}`, { expectedSheets: b.images.length });
    const outcomes = await sendMany(h, id, b.images.map((_, k) => k + 1), b.images, new Set());
    res.json({ hubId: h, batchId: id, sent: b.images.length, outcomes });
  } catch (err) {
    next(err);
  }
});

app.post('/admin/attendance', async (req, res, next) => {
  try {
    const { centreId, ...body } = req.body;
    const r = await put(`/centres/${centreId}/attendance`, body);
    res.status(r.status).json(r.body);
  } catch (err) {
    next(err);
  }
});

listen(app, envInt('PORT', 4003));
