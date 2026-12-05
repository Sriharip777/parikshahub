import { useCallback, useEffect, useState } from 'react';

type Json = any;

const BOARD_KEY = 'ph-board-token';

/**
 * All calls go to /api/<service>/... : the Vite dev server proxies them
 * locally, Vercel rewrites them to the deployed backend. Operator calls carry
 * the board login token.
 */
export async function api(method: string, path: string, body?: unknown, token?: string | null): Promise<{ status: number; body: Json }> {
  const t = token === undefined ? localStorage.getItem(BOARD_KEY) : token;
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Json = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

function BoardLogin() {
  const [token, setToken] = useState(localStorage.getItem(BOARD_KEY));
  const [user, setUser] = useState('board');
  const [pass, setPass] = useState('');
  const [err, setErr] = useState('');
  if (token)
    return (
      <div className="loginbar">
        Signed in as <b>board</b>{' '}
        <button
          className="ghost"
          onClick={() => {
            localStorage.removeItem(BOARD_KEY);
            setToken(null);
          }}
        >
          Sign out
        </button>
      </div>
    );
  return (
    <form
      className="loginbar"
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await api('POST', '/api/portal/auth/login', { username: user, password: pass }, null);
        if (r.status === 200 && r.body.role === 'board') {
          localStorage.setItem(BOARD_KEY, r.body.token);
          setToken(r.body.token);
          setErr('');
        } else setErr('Login failed');
      }}
    >
      <span>Board login</span>
      <input value={user} onChange={(e) => setUser(e.target.value)} placeholder="username" autoComplete="off" />
      <input value={pass} onChange={(e) => setPass(e.target.value)} placeholder="password" type="password" autoComplete="off" />
      <button className="ghost" type="submit">
        Sign in
      </button>
      {err && <span className="err">{err}</span>}
    </form>
  );
}

export function App() {
  const [tab, setTab] = useState<'payment' | 'candidate'>('payment');
  return (
    <div className="page">
      <header>
        <div>
          <h1>ParikshaHub</h1>
          <p className="sub">Demo console</p>
        </div>
        <BoardLogin />
      </header>
      <nav className="tabs">
        <button className={tab === 'payment' ? 'on' : ''} onClick={() => setTab('payment')}>
          Payment under gateway failure
        </button>
        <button className={tab === 'candidate' ? 'on' : ''} onClick={() => setTab('candidate')}>
          Candidate portal
        </button>
      </nav>
      {tab === 'payment' ? <PaymentDemo /> : <CandidatePortal />}
    </div>
  );
}

/** What a candidate sees: login, admit card, result with reasons; plus the public QR check. */
function CandidatePortal() {
  const [id, setId] = useState('');
  const [dob, setDob] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [card, setCard] = useState<Json>(null);
  const [result, setResult] = useState<Json>(null);
  const [verify, setVerify] = useState<Json>(null);
  const [err, setErr] = useState('');

  const load = async (t: string) => {
    const [c, r] = await Promise.all([api('GET', '/api/portal/me/admit-card', undefined, t), api('GET', '/api/portal/me/result', undefined, t)]);
    setCard(c.body);
    setResult(r.status === 200 ? r.body : { message: r.body?.error ?? 'not published' });
    if (c.body?.cardId) setVerify((await api('GET', `/api/portal/verify/card/${c.body.cardId}`, undefined, null)).body);
  };

  return (
    <main className="single">
      <div className="card">
        <h2>Candidate login</h2>
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await api('POST', '/api/portal/auth/login', { applicantId: id.trim(), dateOfBirth: dob.trim() }, null);
            if (r.status !== 200) return setErr(r.body?.error ?? 'Login failed');
            setErr('');
            setToken(r.body.token);
            await load(r.body.token);
          }}
        >
          <input value={id} onChange={(e) => setId(e.target.value)} placeholder="Application ID" size={38} />
          <input value={dob} onChange={(e) => setDob(e.target.value)} placeholder="Date of birth YYYY-MM-DD" />
          <button type="submit" style={{ width: 'auto' }}>
            Sign in
          </button>
        </form>
        {err && <p className="err">{err}</p>}
      </div>
      {token && (
        <div className="grid2">
          <div className="card">
            <h2>Admit card</h2>
            <dl className="kv">
              <dt>Status</dt>
              <dd>
                <Badge value={card?.status} />
              </dd>
              {card?.seat && (
                <>
                  <dt>Roll number</dt>
                  <dd className="mono">{card.seat.rollNo}</dd>
                  <dt>Centre</dt>
                  <dd>{card.seat.centre}</dd>
                  <dt>Shift</dt>
                  <dd>{card.seat.shift}</dd>
                </>
              )}
              {card?.version && (
                <>
                  <dt>Card version</dt>
                  <dd>{card.version}</dd>
                </>
              )}
              {verify && (
                <>
                  <dt>QR check</dt>
                  <dd>
                    <Badge value={verify.status} />
                  </dd>
                </>
              )}
            </dl>
            {card?.message && <p className="muted">{card.message}</p>}
            {card?.status === 'READY' && (
              <button
                style={{ marginTop: 12 }}
                onClick={async () => {
                  const res = await fetch('/api/portal/me/admit-card/pdf', { headers: { authorization: `Bearer ${token}` } });
                  const url = URL.createObjectURL(await res.blob());
                  window.open(url, '_blank');
                }}
              >
                Download admit card (PDF)
              </button>
            )}
          </div>
          <div className="card">
            <h2>Result</h2>
            {result?.current ? (
              <>
                <dl className="kv">
                  <dt>Revision</dt>
                  <dd>
                    {result.current.revision} ({result.current.reason})
                  </dd>
                  <dt>Normalised marks</dt>
                  <dd>{result.current.normalised}</dd>
                  <dt>Raw marks</dt>
                  <dd>{result.current.raw}</dd>
                  <dt>Rank</dt>
                  <dd>{result.current.rank}</dd>
                  <dt>Selected</dt>
                  <dd>{result.current.selectedDepartment ?? 'not selected'}</dd>
                </dl>
                <h2 style={{ marginTop: 14 }}>Why my marks changed</h2>
                {result.revisions.map((r: Json) => (
                  <div key={r.revision} className="rev">
                    <b>Revision {r.revision}</b> · {r.reason}
                    <ul>
                      {(r.explanation ?? []).map((x: string, i: number) => (
                        <li key={i}>{x}</li>
                      ))}
                      {!r.explanation?.length && <li className="muted">no change for you</li>}
                    </ul>
                  </div>
                ))}
              </>
            ) : (
              <p className="muted">{result?.message ?? '...'}</p>
            )}
          </div>
        </div>
      )}
    </main>
  );
}

interface Faults {
  createDelayMs: number;
  createDelayCount: number;
  callbackCount: number;
  holdLastCallback: boolean;
  statusLagMs: number;
  failPayment: boolean;
}
const SCENARIO_1: Faults = {
  createDelayMs: 4000,
  createDelayCount: 1,
  callbackCount: 2,
  holdLastCallback: true,
  statusLagMs: 1500,
  failPayment: false,
};
const NORMAL: Faults = { createDelayMs: 0, createDelayCount: 0, callbackCount: 1, holdLastCallback: false, statusLagMs: 0, failPayment: false };

interface State {
  applicant?: Json;
  orders: Json[];
  events: Json[];
  notifications: Json[];
  ledger?: Json;
  sms: Json[];
}

const short = (id?: string) => (id ? id.slice(0, 8) : '');
const time = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString() : '');

function PaymentDemo() {
  const [faults, setFaults] = useState<Faults>(SCENARIO_1);
  const [applicantId, setApplicantId] = useState<string>();
  const [phone, setPhone] = useState<string>();
  const [state, setState] = useState<State>({ orders: [], events: [], notifications: [], sms: [] });
  const [log, setLog] = useState<{ at: string; text: string; kind?: 'ok' | 'warn' }[]>([]);
  const [busy, setBusy] = useState(false);
  const [clock, setClock] = useState<string>();

  const note = (text: string, kind?: 'ok' | 'warn') =>
    setLog((l) => [{ at: new Date().toLocaleTimeString(), text, kind }, ...l].slice(0, 40));

  const refresh = useCallback(async () => {
    if (!applicantId || !phone) return;
    const [fee, n, ledger, sms] = await Promise.all([
      api('GET', `/api/app/admin/applicants/${applicantId}/fee`),
      api('GET', `/api/notify/admin/notifications?candidateId=${applicantId}`),
      api('GET', `/api/gw/admin/ledger/${applicantId}`),
      api('GET', `/api/sms/admin/messages?to=${phone}`),
    ]);
    setState({
      applicant: fee.body.applicant,
      orders: fee.body.orders,
      events: fee.body.events,
      notifications: n.body ?? [],
      ledger: ledger.body,
      sms: sms.body ?? [],
    });
  }, [applicantId, phone]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 1000);
    return () => clearInterval(t);
  }, [refresh]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      note(`${label} failed: ${String(e)}`, 'warn');
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const applyFaults = () =>
    run('faults', async () => {
      await api('POST', '/api/gw/admin/reset');
      await api('POST', '/api/gw/admin/faults', faults);
      note(`Gateway faults applied: ${describeFaults(faults)}`);
    });

  const newApplicant = () =>
    run('apply', async () => {
      await api('POST', '/api/app/admin/clock/reset');
      const p = `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;
      const r = await api('POST', '/api/app/applicants', { name: 'Demo Candidate', phone: p, dateOfBirth: '2000-01-15' });
      setApplicantId(r.body.id);
      setPhone(p);
      setClock(undefined);
      note(`Applicant ${short(r.body.id)} created, phone ${p}`, 'ok');
    });

  const pay = (times: number) =>
    run('pay', async () => {
      const t0 = performance.now();
      const results = await Promise.all(Array.from({ length: times }, () => api('POST', `/api/app/applicants/${applicantId}/fee/pay`)));
      const ms = Math.round(performance.now() - t0);
      const statuses = results.map((r) => `${r.status} ${r.body?.status ?? r.body?.feeStatus ?? ''}`.trim());
      note(`Pay ×${times} (${ms} ms) → ${statuses.join(' | ')}`, results.every((r) => r.status < 300) ? 'ok' : 'warn');
    });

  const lateCallback = () =>
    run('late', async () => {
      const c = await api('POST', '/api/app/admin/clock/advance', { ms: 3_600_000 });
      setClock(c.body.now);
      const r = await api('POST', '/api/gw/admin/release-held');
      note(`Clock +1 hour → ${new Date(c.body.now).toLocaleTimeString()}; released ${r.body.released} held callback(s)`);
    });

  const checks = applicantId ? computeChecks(state) : [];
  const allOk = checks.length > 0 && checks.every((c) => c.ok);

  return (
    <>
      <main>
        <section className="col controls">
          <div className="card">
            <h2>
              <span className="n">1</span> Gateway faults
            </h2>
            <div className="presets">
              <button className="ghost" onClick={() => setFaults(SCENARIO_1)}>
                Scenario 1 preset
              </button>
              <button className="ghost" onClick={() => setFaults(NORMAL)}>
                No faults
              </button>
            </div>
            <Field label="Create call delay (ms)" hint="Our client gives up at 2000 ms">
              <input type="number" value={faults.createDelayMs} onChange={(e) => setFaults({ ...faults, createDelayMs: +e.target.value })} />
            </Field>
            <Field label="Delayed create calls">
              <input type="number" value={faults.createDelayCount} onChange={(e) => setFaults({ ...faults, createDelayCount: +e.target.value })} />
            </Field>
            <Field label="Success callbacks sent">
              <input type="number" min={1} value={faults.callbackCount} onChange={(e) => setFaults({ ...faults, callbackCount: +e.target.value })} />
            </Field>
            <Field label="Status query lag (ms)" hint="Callback says paid, status still pending">
              <input type="number" value={faults.statusLagMs} onChange={(e) => setFaults({ ...faults, statusLagMs: +e.target.value })} />
            </Field>
            <label className="check">
              <input type="checkbox" checked={faults.holdLastCallback} onChange={(e) => setFaults({ ...faults, holdLastCallback: e.target.checked })} />
              Hold last callback (arrives an hour late)
            </label>
            <label className="check">
              <input type="checkbox" checked={faults.failPayment} onChange={(e) => setFaults({ ...faults, failPayment: e.target.checked })} />
              Payment fails at gateway
            </label>
            <button disabled={busy} onClick={applyFaults}>
              Apply faults
            </button>
          </div>

          <div className="card">
            <h2>
              <span className="n">2</span> Applicant
            </h2>
            <button disabled={busy} onClick={newApplicant}>
              New applicant
            </button>
            {applicantId && (
              <dl className="kv">
                <dt>ID</dt>
                <dd className="mono">{short(applicantId)}</dd>
                <dt>Phone</dt>
                <dd className="mono">{phone}</dd>
                <dt>Fee status</dt>
                <dd>
                  <Badge value={state.applicant?.feeStatus} />
                </dd>
                {clock && (
                  <>
                    <dt>Platform clock</dt>
                    <dd className="mono">{new Date(clock).toLocaleTimeString()} (+1h)</dd>
                  </>
                )}
              </dl>
            )}
          </div>

          <div className="card">
            <h2>
              <span className="n">3</span> Actions
            </h2>
            <div className="stack">
              <button disabled={busy || !applicantId} onClick={() => pay(1)}>
                Pay ₹500
              </button>
              <button disabled={busy || !applicantId} onClick={() => pay(5)}>
                Pay ×5 at the same moment
              </button>
              <button disabled={busy || !applicantId} onClick={lateCallback}>
                +1 hour, deliver late callback
              </button>
            </div>
          </div>
        </section>

        <section className="col state">
          <div className={`card verdict ${checks.length === 0 ? '' : allOk ? 'good' : 'bad'}`}>
            <h2>Invariants</h2>
            {checks.length === 0 ? (
              <p className="muted">Create an applicant to start.</p>
            ) : (
              <ul className="checks">
                {checks.map((c) => (
                  <li key={c.name} className={c.ok ? 'ok' : 'fail'}>
                    <span className="mark">{c.ok ? 'PASS' : 'WAIT'}</span>
                    <span>{c.name}</span>
                    <span className="detail">{c.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="grid2">
            <Table
              title="Fee orders (application DB)"
              rows={state.orders}
              cols={[
                ['Order', (o) => short(o.id)],
                ['Status', (o) => <Badge value={o.status} />],
                ['Gateway id', (o) => short(o.gatewayOrderId?.replace('gw_', ''))],
              ]}
            />
            <Table
              title="Money at gateway"
              rows={[...(state.ledger?.charges ?? []).map((c: Json) => ({ ...c, kind: 'charge' })), ...(state.ledger?.refunds ?? []).map((r: Json) => ({ ...r, kind: 'refund' }))]}
              cols={[
                ['Kind', (r) => r.kind],
                ['Amount', (r) => `₹${r.amountPaise / 100}`],
                ['Ref', (r) => short((r.gatewayOrderId ?? '').replace('gw_', ''))],
              ]}
              footer={state.ledger ? `Net taken: ₹${state.ledger.netPaise / 100}` : undefined}
            />
            <Table
              title="Outbox events → RabbitMQ"
              rows={state.events}
              cols={[
                ['Seq', (e) => e.seq],
                ['Type', (e) => <span className="mono">{`${e.type} v${e.version}`}</span>],
                ['Published', (e) => (e.publishedAt ? time(e.publishedAt) : <Badge value="PENDING" />)],
                ['Trace', (e) => <span className="mono">{short(e.traceId)}</span>],
              ]}
            />
            <Table
              title="Notifications (notify DB) / SMS vendor"
              rows={state.notifications}
              cols={[
                ['Key', (n) => <span className="mono">{n.notificationKey.split(':')[0]}</span>],
                ['Channel', (n) => n.channel],
                ['Status', (n) => <Badge value={n.status} />],
                ['Vendor msgs', () => state.sms.length],
              ]}
            />
          </div>

          <div className="card">
            <h2>Activity</h2>
            <ol className="log">
              {log.map((l, i) => (
                <li key={i} className={l.kind}>
                  <span className="mono">{l.at}</span> {l.text}
                </li>
              ))}
              {log.length === 0 && <li className="muted">Nothing yet.</li>}
            </ol>
          </div>
        </section>
      </main>
    </>
  );
}

function describeFaults(f: Faults) {
  const parts = [];
  if (f.createDelayCount) parts.push(`create delayed ${f.createDelayMs}ms ×${f.createDelayCount}`);
  if (f.callbackCount > 1) parts.push(`${f.callbackCount} callbacks`);
  if (f.holdLastCallback) parts.push('last callback held');
  if (f.statusLagMs) parts.push(`status lags ${f.statusLagMs}ms`);
  if (f.failPayment) parts.push('payment fails');
  return parts.join(', ') || 'none';
}

function computeChecks(s: State) {
  const paid = s.orders.filter((o) => o.status === 'PAID').length;
  const feePaid = s.events.filter((e) => e.type === 'fee.paid').length;
  const unpublished = s.events.filter((e) => !e.publishedAt).length;
  const receipts = s.notifications.filter((n) => n.notificationKey.startsWith('fee-receipt:')).length;
  const vendor = s.sms.filter((m) => String(m.text).includes('fee of')).length;
  const net = s.ledger?.netPaise ?? 0;
  return [
    { name: 'Money taken exactly once (net ₹500)', ok: net === 50000, detail: `₹${net / 100}` },
    { name: 'Exactly one PAID order', ok: paid === 1, detail: `${paid}` },
    { name: 'Exactly one fee.paid event', ok: feePaid === 1, detail: `${feePaid}` },
    { name: 'State and events agree (all published)', ok: s.events.length > 0 && unpublished === 0, detail: `${unpublished} unpublished` },
    { name: 'One receipt per channel', ok: receipts === 1, detail: `${receipts}` },
    { name: 'Vendor got the SMS once', ok: vendor === 1, detail: `${vendor}` },
  ];
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="field">
      <span>
        {label}
        {hint && <small>{hint}</small>}
      </span>
      {children}
    </label>
  );
}

function Badge({ value }: { value?: string }) {
  if (!value) return null;
  return <span className={`badge b-${value.toLowerCase()}`}>{value}</span>;
}

function Table({
  title,
  rows,
  cols,
  footer,
}: {
  title: string;
  rows: Json[];
  cols: [string, (r: Json) => React.ReactNode][];
  footer?: string;
}) {
  return (
    <div className="card">
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p className="muted">Empty</p>
      ) : (
        <table>
          <thead>
            <tr>
              {cols.map(([h]) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {cols.map(([h, f]) => (
                  <td key={h}>{f(r)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {footer && <p className="footer">{footer}</p>}
    </div>
  );
}
