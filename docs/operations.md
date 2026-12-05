# Operations

## What runs

| Component | Kind | Scales by | State |
|---|---|---|---|
| application | API + outbox relay + payment reconciler | replicas (row locks make the reconciler safe to run on every replica) | Postgres `application` |
| allocation | API + event consumer | replicas | Postgres `allocation` |
| allocation-worker | worker, `allocation.jobs` | 1 is enough (runs are serialised by an advisory lock) | Postgres `allocation` |
| cards-worker | worker, `admitcard.jobs` (priority queue) | `--scale cards-worker=N` | Postgres `allocation`, object store |
| scanning | API (hub uploads, attendance) + consumer | replicas behind a load balancer | Postgres `scanning`, object store |
| scan-reader | worker, `scan.read.jobs` | `--scale scan-reader=N` | Postgres `scanning`, object store |
| scoring | API + consumer + run sweeper | replicas | Postgres `scoring` |
| scoring-worker | worker, `scoring.jobs` | `--scale scoring-worker=N` | Postgres `scoring` |
| results | API + consumer + department delivery loop | replicas (delivery loop is idempotent; at most one in-flight per department is preferable, see limits) | Postgres `results` |
| notify-api / notify-worker | API (receipts) / worker (events, senders, fallback) | `--scale notify-worker=N` (shared vendor budget in Redis) | Postgres `notify` |
| portal | read side: login, admit card status, QR check, result lookup | `PORTAL_PROCESSES` (node cluster) and replicas | Redis only |
| RabbitMQ, Postgres, Redis, SeaweedFS (S3) | infrastructure | managed services in production | |

Locally everything is in `docker-compose.yml`; `npm run up` starts it all. One image is built; each container runs a different entrypoint, so each can be scaled, stopped or killed alone.

## Deployed setup (target)

The demo deployment is Railway (one `platform` container running every process via [deploy/platform.ts](../deploy/platform.ts), plus managed Postgres, Redis and a RabbitMQ container) with the console on Vercel; steps in [deploy.md](deploy.md). Production would move the stateful parts to managed services (Postgres with one database per service, Amazon MQ / CloudAMQP for RabbitMQ, ElastiCache for Redis, S3 for objects) and run the stateless containers on ECS/Kubernetes with per-component autoscaling on queue depth.

> The public URL is listed in the README once deployed. It is not part of this repository's automated checks.

## Admit card release (9 lakh cards in the background, 9 lakh downloads in 48 h)

**Measured locally** (Windows laptop, Docker Desktop, 1 cards-worker, prefetch 8): 3,001 cards in about 50 s including a deliberate worker kill and restart: ~60-70 cards/s per worker. PDFs are small (one page, ~5 KB, written directly, no browser).

**At 9 lakh**: the job is CPU + one S3 PUT + one small transaction per card. With 12 workers at ~60/s each the release takes ~21 minutes; 4 workers take about an hour. Workers scale on `admitcard.jobs` queue depth.

**What breaks first**: Postgres connections (each worker holds `prefetch + 2`), then the object store's PUT rate. Keep total pool sizes under `max_connections` (300 locally), or put PgBouncer in front.

**Urgent work** (photo change, centre cancelled) is published with priority 9 and is taken before the remaining bulk messages: in scenario 5 a reissue completes in ~0.3 s.

**Downloads** never touch the services: `GET /me/admit-card` reads Redis; the PDF is read from object storage by its key. In production the portal would return a short-lived pre-signed URL or serve through a CDN; 9 lakh downloads over 48 h is ~5/s average, a few hundred/s at peaks.

## Result day (20 lakh lookups in the first hour, 9 lakh notifications in 30 minutes)

### Lookups

Measured with `npm run load` (autocannon, rotating 300 candidate tokens, `GET /me/result`) against one portal container with 4 processes on the laptop:

| Connections | req/s | p50 ms | p99 ms | max ms | errors |
|---|---|---|---|---|---|
| 25 | ~1,250 | 18 | 43 | 142 | 0 |
| 50 | ~1,290 | 34 | 95 | 174 | 0 |
| 100 | ~1,700 | 53 | 135 | 299 | 0 |
| 200 | ~1,350 | 120 | 737 | 2,615 | 0 |
| 400 | ~1,290 | 211 | 4,765 | 7,957 | 0 |

(First measurement, single process, before the 1-second revision cache; see the README for how to re-run.) Throughput flattens at ~1.3-1.7k req/s and latency climbs from ~200 connections: **the portal's CPU (JWT verification + JSON) is where it starts to struggle**, then Redis round-trips. Result day averages ~560 req/s with peaks of a few thousand per second in the first minutes, so production needs 3-6 portal instances (or a CDN for the static shell plus 2-3 instances) and Redis with a replica. Lookups do not depend on any service behind the portal: scenario 12 stops scoring, results, allocation and application and serves 2,000 lookups with no errors.

### Going live at the minute

- The revision and every candidate's entry are loaded into the read model **before** the minute (`result.batch` events) and the portal refuses to show any of it until `publishAt` on the platform clock has passed (`404` for everyone, same message).
- So publication is a time comparison, not a deployment or a data load: everyone sees it at the same minute, and there is no thundering-herd write at that moment.
- Departments are notified from `publishAt` (deliveries are scheduled for that time).

### Notifications

- SMS vendor: 100/s. 9 lakh by SMS alone needs 2.5 hours, so the result campaign **assigns SMS to the share it can carry in 30 minutes** (100 × 1,800 = 1.8 lakh) and **WhatsApp to the rest**, decided by a hash of the applicant id. Corrections (revision ≥ 2) go only to the candidates whose result changed, by SMS.
- Every SMS without a delivery receipt after 10 minutes (platform clock) is marked UNCONFIRMED and re-sent once by WhatsApp; a WhatsApp message without a receipt after 2 hours goes by SMS. The unique index on (candidate, notification, channel) makes a duplicate on one channel impossible; the vendor's client reference dedupes a resend after a crash.
- Measured (scenario 13, 3,001 recipients): 96 SMS/s against a 100/s vendor, 46 silently dropped, all 46 reached by WhatsApp after the receipt timeout, 0 duplicates.

## How queues drain

- Each worker processes at most `prefetch` messages at a time; the rest wait in RabbitMQ (durable, on disk).
- A failing message waits 1 s, 5 s, 30 s in retry queues; then it goes to `<queue>.dlq` and an `ALERT` line is logged. Nothing is dropped.
- A killed worker's unacked messages return to the queue and are redelivered to another worker; all handlers are idempotent.
- Scoring runs have a sweeper: if a run makes no progress for 60 s, missing sheets are re-queued (safe: scoring is keyed by sheet + key version).

## How marks and money stay correct

- **Money**: database constraints (one active / one paid order per applicant or objection), the gateway status query as the source of truth, reconciler for timeouts, refunds keyed by order id at the gateway. Checked globally after every scenario: gateway ledger per applicant = what our records say.
- **Marks**: answer keys and normalisation are versioned rows; a score is keyed by (sheet, key version); a final mark carries sheet id, key version and norm version; final scoring refuses to start until every shift is complete and every key is FINAL; a published revision is immutable; corrections are new revisions with reasons; the merit list can be deleted and rebuilt from history and must match the published hash.

## Monitoring and alerts

Every log line is JSON with `svc` and `traceId`; one ID follows a request through HTTP calls, outbox rows, AMQP headers and background jobs (`docker compose logs | grep <traceId>`). Alerts to wire up (log-based, e.g. Loki/CloudWatch metric filters):

| Signal | Why |
|---|---|
| `ALERT` in any log | DLQ, corrupt sheet, notification failed permanently, department failing for 8+ attempts, attendance corrected after scoring |
| `<queue>.dlq` depth > 0 | message could not be processed |
| queue depth growth on `admitcard.jobs`, `scoring.jobs` | scale workers |
| outbox rows unpublished > 1 min | broker or relay trouble |
| `fee_orders` in CREATED/PENDING > 15 min | gateway trouble |
| notifications UNCONFIRMED rate > 5% | vendor dropping more than usual |
| portal p99 > 1 s | add portal instances |

## Rough monthly cost (AWS, ap-south-1, on-demand, exam month)

| Item | Size | ~USD/month |
|---|---|---|
| RDS Postgres (one instance, 6 databases) | db.r6g.large, 200 GB | 260 |
| Amazon MQ RabbitMQ | mq.m5.large | 240 |
| ElastiCache Redis | cache.r6g.large + replica | 300 |
| ECS Fargate services/workers | ~16 vCPU / 32 GB average, more on release/result days | 600 |
| S3 + transfer | 2 lakh images × 200 KB × nights + 9 lakh PDFs | 50 |
| ALB + CloudFront | | 60 |
| SMS | 9 lakh × ₹0.15 + fee/notice traffic | ~2,000 (₹1.6 lakh) |
| WhatsApp | ~7 lakh utility messages × ₹0.12 | ~1,000 (₹85,000) |
| **Total** | | **~4,500 / month** in the busy month, ~1,000 otherwise |

Messaging dominates; infrastructure is under a third.
