// Cloud build: compile every process entrypoint to plain JavaScript in dist/.
//
// Locally each component runs with `tsx` (TypeScript compiled on the fly).
// In the single cloud container 17 processes share one memory limit, and
// tsx costs every one of them its own compiler (plus an esbuild helper
// process). Compiling once at image build time removes that cost; the code
// that runs is the same. npm packages stay external (loaded from node_modules).
import { build } from 'esbuild';

const entries = [
  'deploy/platform.ts',
  'scenarios/runner.ts',
  'services/application/main.ts',
  'services/notify/main.ts',
  'services/notify/worker.ts',
  'services/allocation/main.ts',
  'services/allocation/worker.ts',
  'services/allocation/cards-worker.ts',
  'services/scanning/main.ts',
  'services/scanning/worker.ts',
  'services/scoring/main.ts',
  'services/scoring/worker.ts',
  'services/results/main.ts',
  'services/portal/main.ts',
  'simulators/gateway/main.ts',
  'simulators/sms/main.ts',
  'simulators/hub/main.ts',
  'simulators/department/main.ts',
];

await build({
  entryPoints: entries,
  outdir: 'dist',
  outbase: '.',
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  logLevel: 'info',
});
