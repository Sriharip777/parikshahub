import autocannon from 'autocannon';

/**
 * Scaled-down load test of result lookups (the result-day hot path).
 *   npx tsx load/results-lookup.ts [--connections 50,100,200,400] [--seconds 15]
 * Logs in a pool of candidates, then hammers GET /me/result on the portal
 * with rotating tokens at increasing concurrency, and prints where latency
 * and errors start to climb. Needs a published result (scenario 12 or `all`).
 */
const portal = process.env.PORTAL_URL ?? 'http://localhost:3010';
const allocation = process.env.ALLOCATION_URL ?? 'http://localhost:3003';
const application = process.env.APPLICATION_URL ?? 'http://localhost:3001';
const admin = { 'x-admin-token': process.env.ADMIN_TOKEN ?? 'dev-admin-token' };

function arg(name: string, d: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : d;
}

async function tokens(n: number): Promise<string[]> {
  const snap: string[] = await fetch(`${allocation}/admin/allocation/snapshot`, { headers: admin }).then((r) => r.json());
  const ids = snap.map((s) => s.split(':')[0]).slice(0, n * 2);
  const out: string[] = [];
  for (const id of ids) {
    if (out.length >= n) break;
    const a = await fetch(`${application}/applicants/${id}`, { headers: admin }).then((r) => r.json());
    const login = await fetch(`${portal}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ applicantId: id, dateOfBirth: a.dateOfBirth }) });
    if (!login.ok) continue;
    const { token } = await login.json();
    const probe = await fetch(`${portal}/me/result`, { headers: { authorization: `Bearer ${token}` } });
    if (probe.ok) out.push(token);
  }
  return out;
}

async function main() {
  const levels = arg('connections', '25,50,100,200,400').split(',').map(Number);
  const seconds = Number(arg('seconds', '15'));
  const pool = await tokens(Number(arg('candidates', '300')));
  if (!pool.length) throw new Error('no candidate can see a result yet: publish first (npm run scenario -- 12)');
  console.log(`token pool: ${pool.length} candidates\n`);
  console.log('conns   req/s    p50 ms   p99 ms   max ms   errors  non-2xx');
  let k = 0;
  for (const connections of levels) {
    const r = await autocannon({
      url: `${portal}/me/result`,
      connections,
      duration: seconds,
      requests: [{ setupRequest: (req) => ({ ...req, headers: { ...req.headers, authorization: `Bearer ${pool[k++ % pool.length]}` } }) }],
    });
    console.log(
      `${String(connections).padStart(5)} ${String(Math.round(r.requests.average)).padStart(7)} ${String(r.latency.p50).padStart(9)} ${String(r.latency.p99).padStart(8)} ${String(r.latency.max).padStart(8)} ${String(r.errors).padStart(8)} ${String(r.non2xx).padStart(8)}`,
    );
  }
  console.log('\nResult day needs ~20 lakh lookups in the first hour (~560/s average, a few thousand/s at the peak minute).');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
