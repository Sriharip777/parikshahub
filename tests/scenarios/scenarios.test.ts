import { describe, expect, it } from 'vitest';
import { ORDER, runScenario } from '../../scenarios/index';

/**
 * Every scenario as an automated test, against the running stack
 * (`npm run reset` first for a fresh exam). Same code as the runner:
 * each test fails if any of its checks or the invariant checks fail.
 * Order follows the exam's lifecycle.
 */
const seed = Number(process.env.SEED ?? 42);
const size = Number(process.env.WORLD_SIZE ?? 3000);

describe.sequential('scenarios against the live system', () => {
  for (const s of ORDER) {
    it(`scenario ${s.id}: ${s.title}`, async () => {
      const r = await runScenario(s.id, seed, size);
      const failed = r.checks.filter((c) => !c.ok);
      expect(failed, JSON.stringify({ failed, log: r.log }, null, 2)).toEqual([]);
    }, 1_800_000);
  }
});
