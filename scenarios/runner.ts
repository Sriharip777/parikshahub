import { ORDER, runScenario, scenarios } from './index';
import { closeWorld } from './world';

/**
 * Scenario runner.
 *   npx tsx scenarios/runner.ts <id|all|list> [more ids] [--seed N] [--size N]
 * Runs scenarios end to end against the live system, injects faults through
 * the simulators and the chaos switch, then checks every invariant.
 * The world (generated applicants, answers) comes from the seed; run `all`
 * on a fresh stack (`npm run reset`) to replay the whole exam.
 * Exit code 1 if any check fails.
 */
async function main() {
  const args = process.argv.slice(2);
  const opt = (name: string, d: number) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? Number(args[i + 1]) : d;
  };
  const seed = opt('seed', 42);
  const size = opt('size', Number(process.env.WORLD_SIZE ?? 3000));
  const ids = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
  if (!ids.length || ids[0] === 'list') {
    for (const s of ORDER) console.log(`${s.id.padStart(3)}  ${s.title}`);
    return;
  }
  const run = ids[0] === 'all' ? ORDER.map((s) => s.id) : ids;

  let failed = 0;
  const summary: string[] = [];
  for (const id of run) {
    console.log(`\nScenario ${id}: ${scenarios[id]?.title ?? '?'}  (seed ${seed}, world size ${size})`);
    const r = await runScenario(id, seed, size);
    let f = 0;
    for (const c of r.checks) {
      const tag = c.skipped ? 'SKIP' : c.ok ? 'PASS' : 'FAIL';
      console.log(`  ${tag}  ${c.name}${c.detail ? `  [${c.detail}]` : ''}`);
      if (!c.ok) f++;
    }
    failed += f;
    summary.push(`${f ? 'FAIL' : 'PASS'}  ${id.padStart(2)}  ${(r.ms / 1000).toFixed(1).padStart(6)} s  ${r.title}`);
  }
  console.log(`\n${summary.join('\n')}`);
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
  await closeWorld();
  process.exit(failed ? 1 : 0);
}

void main();
