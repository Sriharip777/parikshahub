import cluster from 'node:cluster';
import { timingSafeEqual } from 'node:crypto';
import { redisClient } from '../../packages/core/redis';
import { z } from 'zod';
import { requireRole, signToken, type Role } from '../../packages/core/auth';
import { Clock } from '../../packages/core/clock';
import { env, envInt } from '../../packages/core/config';
import { decodeEvent, EVENTS } from '../../packages/core/events';
import { ah, createApp, HttpError, listen, requireAdmin } from '../../packages/core/http';
import { logger } from '../../packages/core/logger';
import { connectRabbit, consume } from '../../packages/core/rabbit';
import { ObjectStore } from '../../packages/core/s3';
import { applyEvent, clearMetaCache, dobHash, HANDLED, P, visibleRevisions } from './readmodel';

/**
 * Candidate portal and public checks. Serves admit-card status, QR checks
 * and result lookups from its Redis read model only: it keeps answering when
 * allocation, scoring or results are stopped. It has no database of its own.
 */
async function main() {
  const redis = redisClient(env('READMODEL_REDIS_URL', env('REDIS_URL')));
  const clock = new Clock(redisClient(env('REDIS_URL')));
  const store = new ObjectStore();
  const authSecret = env('AUTH_SECRET');
  const admin = requireAdmin(env('ADMIN_TOKEN'));

  // Live updates. Rabbit down at start-up? We still serve what we have.
  if (process.env.PORTAL_CONSUMER !== '0') void (async () => {
    const rabbit = await connectRabbit(env('RABBIT_URL'));
    await consume(rabbit, { queue: 'portal.readmodel', bindings: HANDLED, prefetch: 50 }, (ev) => applyEvent(redis, ev));
  })().catch((err) => logger.error({ err: String(err) }, 'read model consumer not running'));

  const app = createApp();

  // ---- login ----
  const staff: Record<string, { password: string; role: Role; sub: string }> = JSON.parse(
    env(
      'DEMO_USERS',
      JSON.stringify({
        board: { password: 'board-demo', role: 'board', sub: 'board' },
        helpdesk: { password: 'helpdesk-demo', role: 'helpdesk', sub: 'helpdesk' },
        dept01: { password: 'dept-demo', role: 'department', sub: 'D01' },
      }),
    ),
  );
  const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

  app.post(
    '/auth/login',
    ah(async (req, res) => {
      const body = req.body ?? {};
      if (body.username) {
        const u = staff[String(body.username)];
        if (!u || !same(u.password, String(body.password ?? ''))) throw new HttpError(401, 'wrong username or password');
        return void res.json({ token: signToken(authSecret, { sub: u.sub, role: u.role }), role: u.role });
      }
      const p = z.object({ applicantId: z.string().uuid(), dateOfBirth: z.string() }).parse(body);
      const stored = await redis.hget(`${P}cand:${p.applicantId}`, 'dob');
      if (!stored || !same(stored, dobHash(p.dateOfBirth))) throw new HttpError(401, 'application id or date of birth does not match');
      res.json({ token: signToken(authSecret, { sub: p.applicantId, role: 'candidate' }), role: 'candidate' });
    }),
  );

  const candidate = requireRole(authSecret, 'candidate');
  const me = (res: import('express').Response) => (res.locals.claims as { sub: string }).sub;

  async function cardStatus(id: string) {
    const c = await redis.hgetall(`${P}cand:${id}`);
    if (!c.name) throw new HttpError(404, 'unknown candidate');
    const [seated, issued] = await Promise.all([redis.scard(`${P}seated`), redis.scard(`${P}issued`)]);
    const progress = { cardsReady: issued, seatsAllocated: seated };
    if (c.seatStatus === 'UNALLOCATED') return { status: 'NOT_ALLOCATED', message: 'No seat in your preferred districts yet. The board will contact you.', progress };
    if (!c.seatStatus) return { status: 'AWAITING_ALLOCATION', message: 'Seats have not been allocated yet.', progress };
    const card = c.cardId ? await redis.hgetall(`${P}card:${c.cardId}`) : null;
    const current = card && card.status === 'VALID' && c.cardRoll === c.rollNo;
    if (!current) {
      return {
        status: 'GENERATING',
        message: c.cardId ? 'Your admit card is being reissued with your latest details.' : 'Your admit card is in the queue.',
        seat: { rollNo: c.rollNo, centre: c.centre, shift: Number(c.shift) },
        progress,
      };
    }
    return { status: 'READY', cardId: c.cardId, version: Number(c.cardVersion), seat: { rollNo: c.rollNo, centre: c.centre, shift: Number(c.shift) }, progress };
  }

  app.get(
    '/me/admit-card',
    candidate,
    ah(async (_req, res) => res.json(await cardStatus(me(res)))),
  );

  app.get(
    '/me/admit-card/pdf',
    candidate,
    ah(async (_req, res) => {
      const c = await redis.hgetall(`${P}cand:${me(res)}`);
      const card = c.cardId ? await redis.hget(`${P}card:${c.cardId}`, 'status') : null;
      if (!c.cardKey || card !== 'VALID') throw new HttpError(404, 'admit card not ready');
      res.type('application/pdf').send(await store.get(c.cardKey));
    }),
  );

  /** Anyone can check a QR code. No name, photo or contact details. */
  app.get(
    '/verify/card/:cardId',
    ah(async (req, res) => {
      const c = await redis.hgetall(`${P}card:${req.params.cardId}`);
      if (!c.status) return void res.status(404).json({ valid: false, status: 'UNKNOWN' });
      res.json({ valid: c.status === 'VALID', status: c.status, reason: c.reason ?? null, rollNo: c.rollNo, centre: c.centre, shift: Number(c.shift), version: Number(c.version) });
    }),
  );

  /**
   * Result lookup. Before the announced minute: nothing, for everyone.
   * After: the latest revision, plus every earlier revision with the reasons
   * the candidate's marks changed.
   */
  app.get(
    '/me/result',
    candidate,
    ah(async (_req, res) => {
      const id = me(res);
      const now = await clock.now();
      const visible = await visibleRevisions(redis, now);
      if (!visible.length) throw new HttpError(404, 'results are not published yet');
      const history = [];
      for (const r of visible) {
        const raw = await redis.get(`${P}rev:${r.revision}:r:${id}`);
        if (raw) history.push({ revision: r.revision, reason: r.reason, publishedAt: r.publishAt, ...JSON.parse(raw) });
      }
      if (!history.length) throw new HttpError(404, 'no result for this candidate');
      const current = history[history.length - 1];
      res.json({ current, revisions: history.map(({ revision, reason, publishedAt, rank, normalised, raw, explanation }) => ({ revision, reason, publishedAt, rank, normalised, raw, explanation })) });
    }),
  );

  // ---- helpdesk: status and reasons, no photo, no answer sheet ----
  app.get(
    '/helpdesk/candidates/:id',
    requireRole(authSecret, 'helpdesk', 'board'),
    ah(async (req, res) => {
      const c = await redis.hgetall(`${P}cand:${req.params.id}`);
      if (!c.name) throw new HttpError(404, 'unknown candidate');
      const visible = await visibleRevisions(redis, await clock.now());
      const results = [];
      for (const r of visible) {
        const raw = await redis.get(`${P}rev:${r.revision}:r:${req.params.id}`);
        if (raw) {
          const e = JSON.parse(raw);
          results.push({ revision: r.revision, reason: r.reason, rank: e.rank, normalised: e.normalised, explanation: e.explanation });
        }
      }
      res.json({ name: c.name, phone: c.phoneMasked, admitCard: await cardStatus(req.params.id), results });
    }),
  );

  // ---- operations ----
  app.get('/admin/readmodel/stats', admin, ah(async (_req, res) => res.json({ seated: await redis.scard(`${P}seated`), issued: await redis.scard(`${P}issued`), revisions: await redis.zrange(`${P}revs`, 0, -1) })));

  /** Drop the read model and rebuild it from each producer's event history. */
  app.post(
    '/admin/readmodel/rebuild',
    admin,
    ah(async (_req, res) => {
      const t0 = Date.now();
      let removed = 0;
      for (let cursor = '0'; ; ) {
        const [next, keys] = await redis.scan(cursor, 'MATCH', `${P}*`, 'COUNT', 1000);
        if (keys.length) removed += await redis.del(...keys);
        cursor = next;
        if (cursor === '0') break;
      }
      const sources: [string, string[]][] = [
        [env('APPLICATION_URL'), [EVENTS.APPLICANT_REGISTERED]],
        [env('ALLOCATION_URL'), [EVENTS.SEAT_ASSIGNED, EVENTS.SEAT_UNALLOCATED, EVENTS.CARD_ISSUED, EVENTS.CARD_REVOKED]],
        [env('RESULTS_URL'), [EVENTS.RESULT_BATCH, EVENTS.RESULT_SCHEDULED]],
      ];
      let applied = 0;
      for (const [base, types] of sources) {
        for (let after = 0; ; ) {
          const r = await fetch(`${base}/internal/events?after=${after}&types=${types.join(',')}&limit=2000`, { headers: { 'x-admin-token': env('ADMIN_TOKEN') } });
          if (!r.ok) throw new HttpError(502, `${base} history unavailable (${r.status})`);
          const page = (await r.json()) as { seq: number; envelope: unknown }[];
          for (const item of page) {
            await applyEvent(redis, decodeEvent(item.envelope));
            applied++;
          }
          if (page.length < 2000) break;
          after = page[page.length - 1].seq;
        }
      }
      clearMetaCache();
      res.json({ removedKeys: removed, eventsApplied: applied, ms: Date.now() - t0 });
    }),
  );

  listen(app, envInt('PORT', 3010));
}

// Use every core: PORTAL_PROCESSES workers share the port (node:cluster).
// Only the first process consumes events; all of them serve reads.
const processes = envInt('PORTAL_PROCESSES', 1);
if (cluster.isPrimary && processes > 1) {
  for (let i = 0; i < processes; i++) cluster.fork({ PORTAL_CONSUMER: i === 0 ? '1' : '0' });
  cluster.on('exit', (w) => {
    logger.error({ pid: w.process.pid }, 'portal process died; replacing');
    cluster.fork({ PORTAL_CONSUMER: '0' });
  });
} else {
  main().catch((err) => {
    logger.fatal({ err }, 'portal failed to start');
    process.exit(1);
  });
}
