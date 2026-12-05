import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { verifyToken } from '../packages/core/auth';
import { redisClient } from '../packages/core/redis';

/**
 * Cloud entrypoint: runs every service, worker and simulator of ParikshaHub
 * as child processes in ONE container, restarts any that exits (so the
 * worker-kill scenarios work), and exposes them through one public port.
 *
 * Locally, docker-compose runs each of these as its own container instead;
 * this file exists so the platform fits a single cloud service (Railway)
 * next to managed Postgres, Redis and RabbitMQ.
 *
 * Public routes (prefix stripped before forwarding):
 *   /portal/*      candidate portal, QR checks, logins      (open)
 *   /verify/*      QR check short path -> portal             (open)
 *   /app/* /allocation/* /scanning/* /scoring/* /results/* /notify/*
 *                  services; their own auth applies (operator endpoints need
 *                  a board login or the admin token)
 *   /gw/* /sms/* /wa/* /hub/* /dept/*
 *                  simulators: board login or admin token required here
 */

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};

// Managed Postgres gives one URL; each service gets its own database on it.
const pgBase = new URL(env('DATABASE_BASE_URL'));
const dbUrl = (name: string) => {
  const u = new URL(pgBase.toString());
  u.pathname = `/${name}`;
  return u.toString();
};

const local = (port: number) => `http://127.0.0.1:${port}`;
const shared: Record<string, string> = {
  APPLICATION_URL: local(3001),
  NOTIFY_URL: local(3002),
  ALLOCATION_URL: local(3003),
  SCANNING_URL: local(3004),
  SCORING_URL: local(3005),
  RESULTS_URL: local(3006),
  PORTAL_URL: local(3010),
  GATEWAY_URL: local(4001),
  SMS_URL: local(4002),
  HUB_URL: local(4003),
  WHATSAPP_URL: local(4004),
  DEPT_SIM_URL: local(4006),
  DEPT_WEBHOOK_BASE: `${local(4006)}/hooks`,
  GATEWAY_SECRET: env('GATEWAY_SECRET', 'cloud-gateway-secret'),
  VENDOR_SECRET: env('VENDOR_SECRET', 'cloud-vendor-secret'),
  HUB_TOKEN: env('HUB_TOKEN', 'cloud-hub-token'),
  OBJECT_STORE_DIR: env('OBJECT_STORE_DIR', '/data/objects'),
  VERIFY_BASE_URL: `${env('PUBLIC_BASE_URL', 'http://localhost:8080')}/portal`,
  NODE_OPTIONS: env('CHILD_NODE_OPTIONS', '--max-old-space-size=192'),
};

interface Proc {
  name: string;
  script: string;
  env: Record<string, string>;
}

const procs: Proc[] = [
  { name: 'application', script: 'services/application/main.ts', env: { PORT: '3001', DATABASE_URL: dbUrl('application'), PUBLIC_URL: local(3001) } },
  { name: 'notify-api', script: 'services/notify/main.ts', env: { PORT: '3002', DATABASE_URL: dbUrl('notify') } },
  { name: 'allocation', script: 'services/allocation/main.ts', env: { PORT: '3003', DATABASE_URL: dbUrl('allocation') } },
  { name: 'scanning', script: 'services/scanning/main.ts', env: { PORT: '3004', DATABASE_URL: dbUrl('scanning') } },
  { name: 'scoring', script: 'services/scoring/main.ts', env: { PORT: '3005', DATABASE_URL: dbUrl('scoring') } },
  { name: 'results', script: 'services/results/main.ts', env: { PORT: '3006', DATABASE_URL: dbUrl('results') } },
  { name: 'portal', script: 'services/portal/main.ts', env: { PORT: '3010', PORTAL_PROCESSES: env('PORTAL_PROCESSES', '1') } },
  { name: 'allocation-worker', script: 'services/allocation/worker.ts', env: { DATABASE_URL: dbUrl('allocation') } },
  { name: 'cards-worker', script: 'services/allocation/cards-worker.ts', env: { DATABASE_URL: dbUrl('allocation') } },
  { name: 'scan-reader', script: 'services/scanning/worker.ts', env: { DATABASE_URL: dbUrl('scanning') } },
  { name: 'scoring-worker', script: 'services/scoring/worker.ts', env: { DATABASE_URL: dbUrl('scoring') } },
  { name: 'notify-worker', script: 'services/notify/worker.ts', env: { DATABASE_URL: dbUrl('notify') } },
  { name: 'gateway-sim', script: 'simulators/gateway/main.ts', env: { PORT: '4001' } },
  { name: 'sms-sim', script: 'simulators/sms/main.ts', env: { PORT: '4002', CHANNEL: 'sms', RECEIPT_URL: `${local(3002)}/webhooks/sms-receipt` } },
  { name: 'whatsapp-sim', script: 'simulators/sms/main.ts', env: { PORT: '4004', CHANNEL: 'whatsapp', RECEIPT_URL: `${local(3002)}/webhooks/whatsapp-receipt` } },
  { name: 'hub-sim', script: 'simulators/hub/main.ts', env: { PORT: '4003' } },
  { name: 'dept-sim', script: 'simulators/department/main.ts', env: { PORT: '4006' } },
];

const children = new Map<string, ChildProcess>();
let stopping = false;

// Prefer the precompiled JavaScript from deploy/build.mjs (much less memory
// per process); fall back to running the TypeScript through tsx.
function command(script: string): string[] {
  const compiled = `dist/${script.replace(/\.ts$/, '.js')}`;
  return existsSync(compiled) ? [compiled] : ['--import', 'tsx', script];
}

function start(p: Proc, attempt = 0) {
  const child = spawn(process.execPath, command(p.script), {
    env: { ...process.env, ...shared, ...p.env, SERVICE_NAME: p.name },
    stdio: 'inherit',
  });
  children.set(p.name, child);
  const startedAt = Date.now();
  child.on('exit', (code) => {
    if (stopping) return;
    // quick crash loops back off; a long-lived process restarts at once
    const next = Date.now() - startedAt > 30_000 ? 0 : attempt + 1;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(next, 5));
    console.log(JSON.stringify({ svc: 'platform', msg: 'process exited; restarting', proc: p.name, code, delayMs: delay }));
    setTimeout(() => start(p, next), delay);
  });
}

// ---------------- public reverse proxy ----------------
const routes: Record<string, { port: number; guarded: boolean }> = {
  portal: { port: 3010, guarded: false },
  verify: { port: 3010, guarded: false },
  app: { port: 3001, guarded: false },
  notify: { port: 3002, guarded: false },
  allocation: { port: 3003, guarded: false },
  scanning: { port: 3004, guarded: false },
  scoring: { port: 3005, guarded: false },
  results: { port: 3006, guarded: false },
  gw: { port: 4001, guarded: true },
  sms: { port: 4002, guarded: true },
  wa: { port: 4004, guarded: true },
  hub: { port: 4003, guarded: true },
  dept: { port: 4006, guarded: true },
};
const adminToken = env('ADMIN_TOKEN');
const authSecret = env('AUTH_SECRET');

function allowed(req: http.IncomingMessage): boolean {
  if (req.headers['x-admin-token'] === adminToken) return true;
  const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
  return !!bearer && verifyToken(authSecret, bearer)?.role === 'board';
}

const server = http.createServer((req, res) => {
  const url = req.url ?? '/';
  if (url === '/healthz' || url === '/') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return void res.end(JSON.stringify({ ok: true, service: 'parikshahub', processes: [...children.keys()].length }));
  }
  const [, first, ...rest] = url.split('/');
  const route = routes[first];
  if (!route) {
    res.writeHead(404, { 'content-type': 'application/json' });
    return void res.end(JSON.stringify({ error: 'unknown route' }));
  }
  if (route.guarded && !allowed(req)) {
    res.writeHead(401, { 'content-type': 'application/json' });
    return void res.end(JSON.stringify({ error: 'board login required' }));
  }
  // /verify/card/x keeps its path (the portal serves /verify/card/:id)
  const path = first === 'verify' ? url : `/${rest.join('/')}`;
  const upstream = http.request(
    { host: '127.0.0.1', port: route.port, method: req.method, path, headers: { ...req.headers, host: `127.0.0.1:${route.port}` } },
    (up) => {
      res.writeHead(up.statusCode ?? 502, {
        ...up.headers,
        'access-control-allow-origin': '*',
      });
      up.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'service starting or restarting, try again' }));
  });
  req.pipe(upstream);
});

// CORS preflight for the console when it calls the API directly
server.prependListener('request', (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type, authorization, x-admin-token, x-hub-token, x-trace-id',
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    });
    res.end();
  }
});

// ---------------- demo data on first start ----------------
async function seedDemoOnce() {
  if (env('DEMO_SEED', '1') === '0') return;
  const redis = redisClient(env('REDIS_URL'));
  // wait until every API answers
  const apis = [3001, 3002, 3003, 3004, 3005, 3006, 3010, 4001, 4002, 4003, 4004, 4006];
  for (;;) {
    const ok = await Promise.all(apis.map((p) => fetch(`${local(p)}/healthz`).then((r) => r.ok, () => false)));
    if (ok.every(Boolean)) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  // Seeded once a run has completed. A run that was killed part-way (deploy,
  // out of memory) is not marked, so the next start runs it again; the lock
  // keeps an old and a new container (during a redeploy) from both seeding.
  const DONE = 'ph:demo-seeded:v2';
  const LOCK = 'ph:demo-seeding';
  if (await redis.get(DONE)) {
    await redis.quit();
    return console.log(JSON.stringify({ svc: 'platform', msg: 'demo data already present' }));
  }
  // wait while another instance holds the lock (it expires if that one died)
  while (!(await redis.set(LOCK, new Date().toISOString(), 'EX', 900, 'NX'))) {
    console.log(JSON.stringify({ svc: 'platform', msg: 'another instance is seeding demo data; waiting' }));
    await new Promise((r) => setTimeout(r, 60_000));
    if (await redis.get(DONE)) {
      await redis.quit();
      return console.log(JSON.stringify({ svc: 'platform', msg: 'demo data already present' }));
    }
  }
  const size = env('DEMO_SIZE', '1000');
  console.log(JSON.stringify({ svc: 'platform', msg: 'seeding demo data by running the scenarios', size }));
  // every scenario except 12 (it stops containers): the full exam, faults included
  const ids = ['1', '2', '4', '5', '6', '3', '7', '15', '16', '8', '9', '10', '11', '13', '14', '17', '18'];
  const runner = spawn(process.execPath, [...command('scenarios/runner.ts'), ...ids, '--seed', env('DEMO_SEED_VALUE', '42'), '--size', size], {
    env: { ...process.env, ...shared, ADMIN_TOKEN: adminToken, RABBIT_API_URL: env('RABBIT_API_URL', 'http://127.0.0.1:1') },
    stdio: 'inherit',
  });
  const keepLock = setInterval(() => void redis.expire(LOCK, 900).catch(() => undefined), 60_000);
  runner.on('exit', (code, signal) => {
    clearInterval(keepLock);
    console.log(JSON.stringify({ svc: 'platform', msg: 'demo seeding finished', code, signal }));
    const done = code !== null ? redis.set(DONE, new Date().toISOString()) : Promise.resolve();
    void done.then(() => redis.del(LOCK)).catch(() => undefined).finally(() => redis.quit().catch(() => undefined));
  });
}

for (const p of procs) start(p);
server.listen(Number(env('PORT', '8080')), () => console.log(JSON.stringify({ svc: 'platform', msg: 'public proxy listening', port: env('PORT', '8080') })));
void seedDemoOnce();

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    stopping = true;
    for (const c of children.values()) c.kill('SIGTERM');
    setTimeout(() => process.exit(0), 3000);
  });
}
