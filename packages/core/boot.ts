import path from 'node:path';
import type express from 'express';
import { redisClient } from './redis';
import { Clock } from './clock';
import { env } from './config';
import { connectDb } from './db';
import { ah, requireAdmin } from './http';
import { mountEventHistory, startOutboxRelay } from './outbox';
import { connectRabbit, openPublisher } from './rabbit';

/** Common start-up for a service process (API or worker). */
export async function boot(service: string, opts: { relay?: boolean; poolSize?: number } = {}) {
  const migrations = path.resolve(`services/${service}/migrations`);
  const { pool, db } = await connectDb(env('DATABASE_URL'), migrations, opts.poolSize);
  const redis = redisClient(env('REDIS_URL'));
  redis.on('error', () => undefined);
  const clock = new Clock(redis);
  const rabbit = await connectRabbit(env('RABBIT_URL'));
  const publisher = await openPublisher(rabbit);
  if (opts.relay !== false) startOutboxRelay(pool, publisher, service);
  return { pool, db, redis, clock, rabbit, publisher };
}

/** Admin hooks every API exposes: shared clock control and event history. */
export function mountCommonAdmin(app: express.Express, ctx: Awaited<ReturnType<typeof boot>>, service: string): express.RequestHandler {
  const admin = requireAdmin(env('ADMIN_TOKEN'));
  app.post('/admin/clock/advance', admin, ah(async (req, res) => res.json({ now: await ctx.clock.advance(Number(req.body.ms ?? 0)) })));
  app.post('/admin/clock/set', admin, ah(async (req, res) => res.json({ now: await ctx.clock.set(new Date(req.body.at)) })));
  app.post(
    '/admin/clock/reset',
    admin,
    ah(async (_req, res) => {
      await ctx.clock.reset();
      res.json({ now: await ctx.clock.now() });
    }),
  );
  app.get('/admin/clock', admin, ah(async (_req, res) => res.json({ now: await ctx.clock.now() })));
  // Fault injection: the worker that takes the N-th job from now exits (kill -9 style).
  app.post(
    '/admin/chaos/crash',
    admin,
    ah(async (req, res) => {
      const worker = String(req.body.worker);
      const afterJobs = Math.max(1, Number(req.body.afterJobs ?? 1));
      await ctx.redis.set(`ph:chaos:crash:${worker}`, String(afterJobs), 'EX', 600);
      res.json({ worker, afterJobs });
    }),
  );
  mountEventHistory(app, ctx.pool, service, admin);
  return admin;
}
