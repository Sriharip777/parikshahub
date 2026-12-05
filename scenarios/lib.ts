/** Shared helpers for scenarios: endpoints, seeded randomness, checks. */
import { createHash } from 'node:crypto';

const inDocker = !!process.env.APPLICATION_URL;
export const urls = {
  application: process.env.APPLICATION_URL ?? 'http://localhost:3001',
  notify: process.env.NOTIFY_URL ?? 'http://localhost:3002',
  allocation: process.env.ALLOCATION_URL ?? 'http://localhost:3003',
  scanning: process.env.SCANNING_URL ?? 'http://localhost:3004',
  scoring: process.env.SCORING_URL ?? 'http://localhost:3005',
  results: process.env.RESULTS_URL ?? 'http://localhost:3006',
  portal: process.env.PORTAL_URL ?? 'http://localhost:3010',
  gateway: process.env.GATEWAY_URL ?? 'http://localhost:4001',
  sms: process.env.SMS_URL ?? 'http://localhost:4002',
  whatsapp: process.env.WHATSAPP_URL ?? 'http://localhost:4004',
  hub: process.env.HUB_URL ?? 'http://localhost:4003',
  dept: process.env.DEPT_SIM_URL ?? 'http://localhost:4006',
  rabbitApi: process.env.RABBIT_API_URL ?? (inDocker ? 'http://rabbitmq:15672' : 'http://localhost:15672'),
};
const ADMIN = { 'x-admin-token': process.env.ADMIN_TOKEN ?? 'dev-admin-token' };

export async function call<T = any>(
  method: string,
  url: string,
  body?: unknown,
  opts: { token?: string; noAdmin?: boolean; timeoutMs?: number } = {},
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(opts.noAdmin ? {} : ADMIN) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed as T };
}

/** call() that throws on non-2xx, for setup steps. */
export async function must<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await call<T>(method, url, body);
  if (r.status >= 300) throw new Error(`${method} ${url} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
}

export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const hashNum = (s: string) => createHash('sha256').update(s).digest().readUInt32BE(0);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | false | null>, timeoutMs = 60_000, every = 500): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
      last = v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > until) throw new Error(`timed out waiting for: ${what} (last: ${String(last).slice(0, 200)})`);
    await sleep(every);
  }
}

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
  skipped?: boolean;
}

export interface ScenarioResult {
  id: string;
  title: string;
  seed: number;
  checks: Check[];
  log: string[];
  ms: number;
}

export class Ctx {
  checks: Check[] = [];
  log: string[] = [];
  readonly rand: () => number;
  constructor(
    readonly seed: number,
    readonly size: number,
  ) {
    this.rand = seededRandom(seed);
  }
  step(msg: string) {
    this.log.push(msg);
    if (!process.env.VITEST) console.log(`  - ${msg}`);
  }
  check(name: string, ok: boolean, detail?: string) {
    this.checks.push({ name, ok, detail });
  }
  skip(name: string, why: string) {
    this.checks.push({ name, ok: true, skipped: true, detail: why });
  }
  phone(): string {
    return `9${Math.floor(this.rand() * 1e9)
      .toString()
      .padStart(9, '0')}`;
  }
}

export interface Scenario {
  id: string;
  title: string;
  run(ctx: Ctx): Promise<void>;
}

export const rollNo = (shift: number, centreId: number, seatNo: number) => `${shift}${String(centreId).padStart(3, '0')}${String(seatNo).padStart(4, '0')}`;
