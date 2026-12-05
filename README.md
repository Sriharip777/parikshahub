# ParikshaHub

The platform that takes a state recruitment exam from application to final selection: fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications. It is built so that last year's failures cannot repeat, under retries, crashes, duplicates and reordering.

- **Live demo console**: https://parikshahub-eight.vercel.app (Vercel; payment scenario, candidate portal, board login)
- **Live backend**: https://parikshahub-production.up.railway.app (Railway; all services, workers and simulators, seeded with the scenario run). Example: [`/portal/healthz`](https://parikshahub-production.up.railway.app/portal/healthz)
- How it is deployed: [docs/deploy.md](docs/deploy.md)
- **Complete guide (PDF)**: [docs/ParikshaHub-Guide.pdf](docs/ParikshaHub-Guide.pdf): live URLs, logins, using the console and API, demo data, scenarios, deployment steps, local run, troubleshooting (source: [docs/guide.html](docs/guide.html))
- **Walkthrough video**: _to be added_

## Run it (only Docker needed)

```bash
docker compose up -d --build        # or: npm run up
```

One command starts every service, worker, data store, broker, object store, simulator and the console: 22 containers. Demo data is created by the scenario runner (below), deterministically from a seed.

| Component | Port | What it is |
|---|---|---|
| web | [5173](http://localhost:5173) | demo console (React + Vite): payment scenario, live invariants |
| portal | 3010 | candidate / public / helpdesk read side (Redis read model only) |
| application | 3001 | applicants, fees, objections, gateway webhook |
| notify-api | 3002 | notification receipts, reach reports |
| allocation | 3003 | centres, seat allocation, admit cards |
| scanning | 3004 | hub uploads, attendance, review queue |
| scoring | 3005 | answer keys, scoring runs, normalisation |
| results | 3006 | revisions, merit list, departments |
| allocation-worker, cards-worker, scan-reader, scoring-worker, notify-worker | - | queue workers |
| gateway-sim 4001, sms-sim 4002, hub-sim 4003, whatsapp-sim 4004, dept-sim 4006 | | simulators with fault switches |
| rabbitmq | [15672](http://localhost:15672) (ph / ph) | broker UI |
| postgres 55432, redis 6379, objectstore (S3) 8333 | | infrastructure |

Start over with a fresh exam: `npm run reset` (drops all volumes and starts again).

## Scenario runner

```bash
npm install                                   # once, for the runner and tests on the host
npm run scenario -- list                      # the 18 scenarios
npm run scenario -- all --seed 42 --size 3000 # the whole exam, in lifecycle order, on a fresh stack
npm run scenario -- 4                         # one scenario (prerequisite stages run first)
```

Or with nothing but Docker: `docker compose run --rm runner npx tsx scenarios/runner.ts all` (scenario 12's "stop the services" step needs the docker CLI and is skipped inside the container).

Each scenario injects its faults (simulator switches, the clock, the worker-kill switch), checks its own outcome, then checks every invariant that applies. The world (applicants, seats, answers) is generated from `--seed`, so a run is repeatable. Exit code 1 on any failure.

## Tests

```bash
npm run test:unit        # unit + property-based tests (no stack needed)
npm run test:scenarios   # all 18 scenarios as tests against the running stack (fresh stack: npm run reset)
FULL_SCALE=1 npx vitest run tests/unit/allocation.property.test.ts   # allocation for 9 lakh applicants
```

Property-based (fast-check): allocation invariants 2-4 under random sequences of initial allocation, late applicants and centre cancellations; marking arithmetic; merit order independence.

## Load test

```bash
npm run load -- --connections 25,50,100,200,400 --seconds 15
```

Result lookups (`GET /me/result`) at increasing concurrency, printing req/s, p50/p99 and errors. Needs a published result (run scenario 12 first). Numbers and where it struggles: [docs/operations.md](docs/operations.md#result-day-20-lakh-lookups-in-the-first-hour-9-lakh-notifications-in-30-minutes).

## Scale a worker, kill a component

```bash
docker compose up -d --scale cards-worker=4 --scale scoring-worker=3
docker compose kill scoring-worker          # messages wait in RabbitMQ; restart and it carries on
docker compose stop scoring results         # the portal keeps answering lookups
```

Workers can also be killed mid-job from the API (used by scenarios 4 and 11):
`POST /admin/chaos/crash {"worker":"cards-worker","afterJobs":500}` on any service.

## Demo logins

| Role | How |
|---|---|
| Board (operator) | `POST :3010/auth/login {"username":"board","password":"board-demo"}`; internal automation uses `x-admin-token: dev-admin-token` |
| Helpdesk | `{"username":"helpdesk","password":"helpdesk-demo"}` |
| Department D01 | `{"username":"dept01","password":"dept-demo"}` |
| Candidate | `{"applicantId":"<id>","dateOfBirth":"YYYY-MM-DD"}` (any seeded applicant; `GET :3001/applicants/<id>` with the admin token shows the date of birth) |

All demo secrets are development values set in `docker-compose.yml`; override them with environment variables for any real deployment.

## Tracing

Every log line is JSON with `svc` and `traceId`. One id follows a request through HTTP, the outbox, AMQP headers and background jobs:

```bash
docker compose logs | grep <traceId>
```

## Documents

| Document | Contents |
|---|---|
| [docs/solution.md](docs/solution.md) | requirements derived, conflicts and decisions, architecture diagram, service boundaries, decision records, scenario table, limitations, AI use |
| [docs/events.md](docs/events.md) | every event and queue: shapes, versions, producers, consumers, retry rules, department signature verification |
| [docs/openapi.yaml](docs/openapi.yaml) | public, candidate, hub, department and operator endpoints |
| [docs/operations.md](docs/operations.md) | deployed setup, admit-card release and result day, scaling, failure modes, monitoring, cost |
| [docs/deploy.md](docs/deploy.md) | step-by-step deployment (Railway + Vercel) and how to use the deployed system |

## Repository layout

```
packages/core/     outbox, inbox, broker, clock, tracing, auth, S3, events catalogue, chaos switch
services/<name>/   one folder per service: schema.ts (Drizzle), migrations/, main.ts (API), workers
simulators/        payment gateway, SMS/WhatsApp vendor, scanning hub, department endpoint
scenarios/         scenario runner, world stages, invariant checks
tests/             unit, property-based and scenario tests
load/              result lookup load test
web/               React + Vite demo console
```
