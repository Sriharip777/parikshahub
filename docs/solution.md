# ParikshaHub: solution

## 1. What the problem really is

The brief reads like an exam portal. The grading order says what it is: correctness under failure first. Every failure from last year is a distributed-systems failure:

| Last year | What it really was | Invariant |
|---|---|---|
| Fee charged twice | non-idempotent payment handling, trusting callbacks | 1 |
| Centres over capacity | allocation not constrained at the data layer | 2, 3 |
| Old photo on admit cards | derived document not regenerated when its input changed | 8 |
| Revised key applied to 2 of 3 shifts | the key lived in code/process, not as versioned data with a gate | 5, 6 |
| Results site down | lookups served by the same system that computes results | 12 |
| SMS three times / never | no de-duplication, no delivery tracking, no fallback | 9 |

So the work is mostly: make every state change idempotent, put invariants in the database, version everything that can change, keep the read side separate from the write side, and prove it with fault injection.

## 2. Requirements derived

**Applications and money**
- R1. One exam-fee charge per applicant, whatever the gateway does (timeouts, duplicate or late callbacks, callback and status disagreeing). A success we did not want (duplicate) is refunded automatically, once.
- R2. Objections cost ₹100 per question, only while the provisional key is published; upheld = the final key differs from the provisional key on that question (changed, extra correct answer, or dropped); upheld ones are refunded once.

**Allocation and admit cards**
- R3. Seats by district preference, then application time; ground-floor seats for those who need them; a scribe implies ground floor; never over capacity; one seat per candidate; deterministic.
- R4. A cancelled centre moves only its candidates, keeping their shift and district where possible.
- R5. One current admit card per seated candidate; replacing a card (seat change, photo change) creates a new version and invalidates the old one everywhere, including the QR check; urgent reissues overtake the bulk release.
- R6. Candidates can always see where their card is, even during generation.

**Scanning and scoring**
- R7. Uploads are resumable and idempotent; the same image is stored and read once; damaged transfers are detected.
- R8. Unreadable or corrupt sheets go to people; they never block other sheets.
- R9. A sheet is scored only for a candidate marked present; attendance can arrive late and out of order.
- R10. Answer keys and normalisation are versioned data; every mark records its sheet, key version and normalisation version.
- R11. Final scoring and normalisation start only when every shift is complete and has a final key.

**Results**
- R12. Results appear at the announced minute for everyone, never before; lookups survive the rest of the platform being down.
- R13. A published result is never edited: corrections are numbered revisions with a reason; candidates see each revision and why their marks changed; affected departments are told, even after downtime.
- R14. Every candidate is told through at least one channel; never twice on one channel; the SMS budget is respected.

**Platform**
- R15. Services own their data and talk through events; state and events never disagree (outbox); consumers survive duplicates, delays, reordering and version changes; one trace id across everything; time can be set.

## 3. Conflicts and open questions, and what I decided

| Where | Tension or gap | Decision |
|---|---|---|
| Chairman | "Never wrong" vs "exact minute, everyone at once" | Results are computed, checked and loaded into the read model before the minute; publication is a time comparison in the portal (`publishAt` on the platform clock). Nothing is computed at the minute. |
| Chairman | "Never wrong" vs "if we correct one" | A revision is immutable. A correction is a new revision with a reason, published like the first; candidates see all revisions and per-question reasons; departments get only the changes. |
| Finance | Callback vs status query disagree | The status query is the source of truth; a callback only triggers a query. A reconciler queries unsettled orders. |
| Finance | Timeout, then the applicant pays again | Only one active order per applicant (DB constraint). A retry returns the same order. If a superseded order succeeds anyway, it is refunded. |
| Finance | Objection "upheld" is not defined | Upheld = the final key differs from the provisional key on that question. Every objector on that question is refunded, not only the first. |
| Controller | Fairness (time order) vs accessibility | Ground-floor candidates are placed first (they compete only for ground-floor seats), then everyone else by time. Others take upper seats first. |
| Controller | Determinism vs a centre cancelling | The initial (FULL) run is recorded with its inputs and is reproducible exactly. A cancellation is a separate deterministic run that moves only the affected people. Re-running the FULL run reproduces the original, by design. |
| Controller | Nobody fits in their 3 districts | Not placed elsewhere silently: reported as unallocated for a board decision (open question, sent to the board). |
| Controller | Scribe | Needs a ground-floor seat; does not consume a second seat (open question). |
| Scanning | Must scoring wait for manual review? | Raw scoring does not wait (sheets are scored as they arrive against the latest key). **Normalisation and publication must wait** for every sheet of every shift, because shift mean and SD need all of them. Enforced: a shift cannot close with open reviews; final scoring refuses to start until all shifts are closed. |
| Scanning | Sheet for an absent candidate | Flagged for a person, never scored. A sheet whose attendance is unknown waits (HELD). |
| Subject experts | Dropped question | +1 for everyone regardless of their mark; counts as neither correct nor wrong (so it does not affect the "fewer wrong answers" tie-break). |
| Brief | Normalisation details | Population SD; overall mean/SD over all candidates' raw marks; a shift with SD 0 gets the overall mean; round half away from zero to 2 places. (Asked the board.) |
| Brief | Ties after date of birth | Applicant id as the final tie-break so the order is total and reproducible. |
| Brief | `*` (two bubbles) | Wrong answer (-0.25). |
| IT cell | 9 lakh notifications in 30 min vs 100 SMS/s | Impossible by SMS alone (2.5 h). The result campaign gives SMS the share it can carry in 30 minutes and sends the rest by WhatsApp; anyone unconfirmed falls back to the other channel. Cost over purity. |
| IT cell | SMS drops 2% silently | We only count a message as delivered on a receipt. No receipt in 10 minutes → WhatsApp. |
| Departments | "Know at once, even if down" | Push (signed webhook, retried for days) plus pull (`/feed?after=seq`). |
| Helpdesk | "Why did my marks change" | Each final mark carries a list of plain-language reasons (key change per question and its effect, normalisation change). |
| Privacy | QR "anyone can check" vs no personal details | The QR check returns validity, roll number, centre and shift only. |
| Absent candidates | Do they get a result? | No result entry (they have no sheet); the portal says "no result". Open question whether to show "Absent". |

## 4. Architecture

```mermaid
flowchart LR
  subgraph Public
    C[Candidate / public / helpdesk]
    H[District hubs]
    D[Departments]
  end
  subgraph Read side
    P[portal<br/>Redis read model]
  end
  subgraph Services
    A[application<br/>applicants, fees, objections]
    AL[allocation<br/>centres, seats, admit cards]
    S[scanning<br/>uploads, attendance, review]
    SC[scoring<br/>keys, marks, normalisation]
    R[results<br/>revisions, merit, departments]
    N[notify<br/>SMS / WhatsApp]
  end
  subgraph Workers
    AW[allocation-worker]
    CW[cards-worker]
    SR[scan-reader]
    SW[scoring-worker]
    NW[notify-worker]
  end
  MQ[(RabbitMQ<br/>ph.events + work queues)]
  OS[(S3 object store)]
  PG[(Postgres<br/>one DB per service)]
  GW[gateway sim] --- A
  C --> P
  C --> A
  H --> S
  R --> D
  A & AL & S & SC & R --> MQ
  MQ --> AL & S & SC & R & N & P
  MQ --> AW & CW & SR & SW & NW
  CW & S & SR --> OS
  P --> OS
  NW --> SMS[SMS sim] & WA[WhatsApp sim]
```

Flow of one candidate: `applicant.registered` → `fee.paid` → allocation run → `seat.assigned` → card job → `admitcard.issued` → (exam) hub upload → read job → attendance gate → `sheet.ready` → provisional score → `answerkey.published` (final) → scoring run tasks → `scores.batch` / `scores.finalised` → revision → `result.batch` / `result.scheduled` → portal + notify + department deliveries.

### Service and worker boundaries, with reasons

| Service | Owns | Why this boundary |
|---|---|---|
| application | applicants, fee orders, objections, gateway callbacks | all money in one place, one set of money invariants |
| allocation | centres, runs, seats, admit cards | seats and cards change together (a moved seat means a new card) |
| scanning | images, uploads, attendance, review queue | the messy outside world (hubs, offline centres, people) stops here; scoring only sees clean `sheet.ready` |
| scoring | keys, scores, normalisation versions, final marks | everything versioned about marks |
| results | revisions, merit, department deliveries | publication and its audiences |
| notify | contacts, notifications, campaigns | vendors, budgets and fallbacks in one place |
| portal | Redis read model only | must stay up when everything else is down; no database writes |

Workers are separate processes because they scale on their own queues and are killed in the scenarios: allocation-worker (one run at a time), cards-worker (CPU + S3), scan-reader (I/O), scoring-worker (CPU), notify-worker (vendor-bound).

No service reads another's database. Rebuilds read other services' **event history** through their API (`/internal/events`), not their tables.

## 5. Decision records

**ADR-001 Broker: RabbitMQ.** Needed: durable work queues with per-message priority (urgent reissues), dead-lettering, delayed retries, back-pressure (prefetch), fan-out of events to independent consumers. RabbitMQ does all of these natively and is one container. Kafka would give replay but no priorities and a heavier local setup; replay is covered by keeping the outbox as history. Redis Streams/BullMQ would put money events on the cache. Redis stays for the read model, the shared clock and rate budgets.

**ADR-002 Transactional outbox + inbox everywhere.** Events are rows written in the state change's transaction; a relay publishes them. Consumers record message ids in the same transaction as their writes. Gives "state and events never disagree" and "consumers cope with duplicates" with one mechanism, at the cost of at-least-once publishing (consumers must dedupe, which they do).

**ADR-003 Payments: status query is truth; constraints in the DB.** Partial unique indexes make a second active or paid order impossible even under concurrency; our order id is the gateway's merchant order id (idempotent create); refunds use `refund:<order id>` as idempotency key.

**ADR-004 Invariants as constraints, not checks.** Seat capacity: `CHECK (seat_no BETWEEN 1 AND capacity)` + `UNIQUE (centre, shift, seat_no) WHERE active`. One seat: `UNIQUE (applicant) WHERE active`. Ground floor: `CHECK (NOT needs_ground OR seat_no <= ground_capacity)`. One card: `UNIQUE (applicant) WHERE issued`. One score per key version: primary key. One notification per channel: unique index.

**ADR-005 Allocation is a pure function.** Sorted inputs, no randomness, explicit tie-breaks, best-slot choice with deterministic ties. The FULL run records its cut-off and centre snapshot and a hash of inputs and output, so `verify` recomputes and compares. Full scale (9 lakh) takes ~1.2 s in-process.

**ADR-006 A run is one transaction.** Allocation runs and normalisation write all their rows and events in one transaction. A killed worker leaves nothing half-done; the redelivered job runs again. (For 9 lakh rows this is a large but bounded transaction; see limitations.)

**ADR-007 Admit card jobs are "reconcile this candidate".** The job does not say what to generate; the worker compares the current seat and photo with the current card and does only what is missing. Duplicate or stale jobs become no-ops; this is what makes the killed-worker run end with no gaps and no duplicates.

**ADR-008 Read model in Redis, built only from events.** The portal never calls services. Handlers are idempotent and order-tolerant (version guards, "INVALID is final"). It can be dropped and rebuilt by replaying producers' histories.

**ADR-009 Publication = time comparison on the platform clock.** Data is loaded ahead; the portal compares `publishAt` with `clock.now()` per request. The clock is a shared offset in Redis that every service reads, so tests and scenarios can move time.

**ADR-010 Events evolve additively.** New versions only add fields; consumers ignore unknown fields and upcast older versions; producers choose the version they emit.

**ADR-011 One image, many entrypoints, `tsx` at runtime.** Simpler build, one dependency set; each component is still its own container. Trade-off: slower cold start than precompiled JS.

**ADR-012 S3 store: SeaweedFS.** MinIO's public images are no longer pullable; SeaweedFS's S3 gateway is a single container.

## 6. Scenario status

All scenarios run through the runner (`npm run scenario -- <id>`) and as automated tests (`tests/scenarios/scenarios.test.ts`), with fault injection and the invariant checks after each one.

| # | Scenario | Status | How it is proven |
|---|---|---|---|
| 1 | Payment: timeout, duplicate + late callback | Pass | gateway create delayed past our timeout, 2 callbacks, one released after the clock moves 1 h, status lags; 5 concurrent retries; ledger shows ₹500 once |
| 2 | Allocation for 9 lakh, re-run identical | Pass | live at 3,000; 9 lakh in the unit test (`FULL_SCALE=1`); `verify` compares input/output hashes; DB constraints |
| 3 | Centre with 900 cancels | Pass | the largest centre (scaled) is cancelled; nobody else moves; cards reissued; old QR invalid; one notice each |
| 4 | Card generation, worker killed | Pass | chaos switch kills cards-worker after 40% of cards; no gaps, no duplicates |
| 5 | Photo update jumps the bulk run | Pass | urgent priority; only that card changes |
| 6 | Downloads during generation | Pass | 200 candidates poll during the run; no errors; GENERATING then READY |
| 7 | Upload breaks and resumes; batch uploaded twice | Pass | hub sim breaks mid-batch and resumes from `missing`; damaged transfer rejected by checksum; duplicate batch from another hub stores nothing new |
| 8 | Unreadable sheets to people; when scoring must wait | Pass | ~0.6% unreadable go to review; others scored at once; closing a shift and final scoring are refused until reviewed |
| 9 | Objections paid and refunded once | Pass | every payment calls back twice; upheld = changed/dropped questions; refunds once; global money check |
| 10 | Revised key: 3 changed, 1 dropped | Pass | all sheets re-scored; traceable marks; per-question explanations |
| 11 | Scoring worker crashes mid re-score | Pass | killed after 2 tasks (and again in a drill); run completes; no double scoring |
| 12 | Live at the minute; lookups with scoring stopped | Pass | 404 for everyone one second before, 200 at the minute; scoring, results, allocation, application stopped; 2,000 lookups, 0 errors (needs the docker CLI, so run it from the host) |
| 13 | SMS 100/s, 2% silent drops | Pass | rate held at ~96/s; unconfirmed re-sent by WhatsApp; everyone reached; 0 duplicates |
| 14 | Wrong normalisation after publication | Pass | revision 1 is published from a run with a buggy shift-2 statistic; correction run + revision 2; one affected department down for a day, then delivered |
| 15 | Late, out-of-order attendance | Pass | newer report (absent) arrives before a stale one (present); sheet flagged, never scored |
| 16 | Corrupt image | Pass | review item + ALERT; the rest of the batch is processed |
| 17 | Event shape change | Pass | v1 and future v3 messages on the live broker next to v2; no dead letters; unit tests for both directions |
| 18 | Merit list deleted and rebuilt | Pass | rebuilt from score history, hash equals the published hash; portal read model rebuilt from event history, answers identical |

Invariants 2-4 are also tested with random action sequences (`tests/unit/allocation.property.test.ts`, fast-check: random candidates, late arrivals and cancellations, checked after every action).

## 7. Known bugs and limitations

- **Scale tested**: the live scenarios run at 3,000 applicants (`--size` raises it). Allocation is tested at 9 lakh in-process. One-transaction runs (allocation, normalisation) at 9 lakh rows would hold a long transaction; production would write in chunks to a staging table and switch atomically.
- **Scenario 12 needs the docker CLI** to stop services; from inside the runner container that part is skipped and says so.
- **Scenarios share one exam.** Each is runnable on demand, but some are one-time events (the first publication, the first card release); run on a fresh stack (`npm run reset`) to replay them; on a used stack they verify what happened.
- **Department deliveries** are sent by every results replica's loop; two replicas could send the same entry concurrently. Departments must dedupe on `deliveryId` (documented); a lease would remove the duplicate send.
- **Candidate login** is application id + date of birth (demo). Production needs OTP.
- **Admit card PDF** shows a photo placeholder with the photo version, not the image.
- **Absent candidates** get "no result" rather than an explicit "Absent".
- **Cloud deployment** packs all processes into one container ([deploy/platform.ts](../deploy/platform.ts)) next to managed Postgres, Redis and RabbitMQ, and stores objects on a volume instead of S3; steps in [deploy.md](deploy.md).
- The web console covers scenario 1 interactively; other flows are driven through the runner and APIs.

## 8. Where AI was used and how I checked it

Claude (Anthropic) was used throughout: drafting service code, the scenario runner, tests and these documents. How the output was checked:
- **Every scenario ran against the live stack**, with faults injected; failures were investigated from logs and data. Real bugs found this way: a race where attendance and sheet reading ran at the same time and left sheets waiting forever (fixed with row locking + a sweeper); scenario 12 initially counted absent candidates as failures; scenario 14 initially published an already-corrected result; the event history endpoint was not behind a login (personal data).
- **Invariants live in the database** where possible, so a wrong line of code fails loudly instead of corrupting data.
- **Property-based tests** for allocation, marking and merit catch cases nobody wrote down.
- Each design decision above is one I can explain and change live.
