# Walkthrough video plan (3 minutes)

Recording checklist: fresh stack (`npm run reset`), terminal + RabbitMQ UI (localhost:15672) + this repo open.

| Time | Show | Say |
|---|---|---|
| 0:00-0:40 | `docs/solution.md` architecture diagram | Six services, each with its own database; events through RabbitMQ via a transactional outbox; five kinds of workers on their own queues; the portal serves reads from Redis only. |
| 0:40-1:40 | `npm run scenario -- 1 2 4` then `docker compose logs \| grep <traceId>` | One candidate end to end: `applicant.registered` → `fee.paid` (gateway faults) → allocation run → `seat.assigned` → card job → `admitcard.issued`. Same trace id in every service. |
| 1:40-2:40 | Scenario 11 live: `npm run scenario -- 8 9 10 11`; RabbitMQ UI shows `scoring.jobs` draining; `docker compose logs scoring-worker \| grep CHAOS` | The worker is killed after 2 tasks; its unacked task returns to the queue; Docker restarts it; the run finishes; checks: no sheet scored twice, every mark traceable. |
| 2:40-3:00 | runner summary (all PASS) | What is not done (solution.md §7). |
