import { env, envInt } from '../../packages/core/config';
import { createApp, hmacVerify, listen } from '../../packages/core/http';
import { logger } from '../../packages/core/logger';

/**
 * Recruiting department endpoint simulator. Verifies the signature the way a
 * real department would (docs/events.md), records what it received, and can
 * be switched "down" per department.
 *
 * POST /admin/down { departmentId, down: true|false }
 * GET  /admin/received/:departmentId
 */
const prefix = env('DEPT_SECRET_PREFIX', 'dept-secret-');
const down = new Set<string>();
const received = new Map<string, { seq: number; deliveryId: string; revision: number; type: string; selected: number }[]>();

const app = createApp();

app.post('/hooks/:dept', (req, res) => {
  const dept = req.params.dept;
  if (down.has(dept)) return void res.status(503).json({ error: 'down' });
  const raw = (req as typeof req & { rawBody?: string }).rawBody ?? '';
  if (!hmacVerify(`${prefix}${dept}`, raw, req.header('x-ph-signature'))) {
    logger.warn({ dept }, 'rejected notification with bad signature');
    return void res.status(401).json({ error: 'bad signature' });
  }
  const list = received.get(dept) ?? [];
  // dedupe on delivery id: a retried delivery is acknowledged, not re-applied
  if (!list.some((x) => x.deliveryId === req.body.deliveryId)) {
    list.push({ seq: req.body.seq, deliveryId: req.body.deliveryId, revision: req.body.revision, type: req.body.type, selected: req.body.selected?.length ?? 0 });
    received.set(dept, list);
  }
  res.json({ ok: true });
});

app.post('/admin/down', (req, res) => {
  const { departmentId, down: isDown } = req.body;
  if (isDown) down.add(departmentId);
  else down.delete(departmentId);
  res.json({ down: [...down] });
});
app.get('/admin/received/:dept', (req, res) => res.json(received.get(req.params.dept) ?? []));
app.post('/admin/reset', (_req, res) => {
  down.clear();
  received.clear();
  res.json({ ok: true });
});

listen(app, envInt('PORT', 4006));
