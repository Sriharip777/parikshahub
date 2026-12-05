import { checkAll } from './invariants';
import { Ctx, type Scenario, type ScenarioResult } from './lib';
import { scenario1 } from './s01-payment-callbacks';
import { scenario2, scenario3, scenario4, scenario5, scenario6 } from './s-allocation';
import { scenario10, scenario11, scenario12, scenario13, scenario14, scenario17, scenario18, scenario9 } from './s-results';
import { scenario15, scenario16, scenario7, scenario8 } from './s-scanning';
import { getWorld } from './world';

/** In exam-lifecycle order: `all` runs them like this on a fresh stack. */
export const ORDER: Scenario[] = [
  scenario1,
  scenario2,
  scenario4,
  scenario5,
  scenario6,
  scenario3,
  scenario7,
  scenario15,
  scenario16,
  scenario8,
  scenario9,
  scenario10,
  scenario11,
  scenario12,
  scenario13,
  scenario14,
  scenario17,
  scenario18,
];
export const scenarios: Record<string, Scenario> = Object.fromEntries(ORDER.map((s) => [s.id, s]));

export async function runScenario(id: string, seed: number, size = Number(process.env.WORLD_SIZE ?? 3000), withInvariants = true): Promise<ScenarioResult> {
  const s = scenarios[id];
  if (!s) throw new Error(`unknown scenario ${id}; known: ${Object.keys(scenarios).join(', ')}`);
  const ctx = new Ctx(seed, size);
  const t0 = Date.now();
  try {
    await s.run(ctx);
  } catch (err) {
    ctx.check('scenario ran to completion', false, String((err as Error).stack ?? err).slice(0, 600));
  }
  if (withInvariants) {
    try {
      const w = await getWorld(ctx);
      const before = ctx.checks.length;
      await checkAll(ctx, w.done);
      for (const c of ctx.checks.slice(before)) c.name = `[after] ${c.name}`;
    } catch (err) {
      ctx.check('[after] invariant checks ran', false, String(err));
    }
  }
  return { id: s.id, title: s.title, seed, checks: ctx.checks, log: ctx.log, ms: Date.now() - t0 };
}
