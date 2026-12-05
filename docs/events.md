# Events and queues

All messages travel through RabbitMQ in one envelope:

```json
{
  "id": "uuid (message id, used for de-duplication)",
  "type": "seat.assigned",
  "version": 2,
  "occurredAt": "ISO-8601",
  "producer": "allocation",
  "key": "aggregate id (usually the applicant id)",
  "traceId": "uuid, the same across every hop of one request or job",
  "data": { }
}
```

Schemas live in code in [`packages/core/events.ts`](../packages/core/events.ts) (zod). The `x-trace-id` and `x-event-version` AMQP headers repeat the envelope's fields.

## Topology

| Thing | Name | Notes |
|---|---|---|
| Events exchange | `ph.events` (topic, durable) | routing key = event type |
| Consumer queue | one per consumer, e.g. `scanning.seats` | durable, `x-max-priority: 10`, bound to the event types it needs |
| Work queues (jobs) | `allocation.jobs`, `admitcard.jobs`, `scan.read.jobs`, `scoring.jobs` | jobs are envelopes too, sent straight to the queue |
| Retry queues | `<queue>.retry.1/2/3` | TTL 1 s, 5 s, 30 s, then dead-letter back to `<queue>` |
| Dead-letter queue | `<queue>.dlq` | after the third retry, or at once for a message that cannot be decoded; an `ALERT` log line is written |

### Delivery rules (every producer and consumer)

- **Producers never publish directly.** A service writes the event to its `outbox` table in the same transaction as the state change. A relay (one per replica, `FOR UPDATE SKIP LOCKED`) publishes with publisher confirms and then marks the row. Crash between the two: the event is published again.
- **Consumers are idempotent.** Each consumer records `(consumer, event id)` in its `inbox` table in the same transaction as its writes; a duplicate is skipped. Some handlers are also naturally idempotent (upserts keyed by business ids; "INVALID is final" in the portal).
- **Out of order.** Handlers do not assume order: version or timestamp guards (`seat.assigned` in the portal, answer key versions, attendance `seq`), and "retry later" when a prerequisite has not arrived yet (for example `fee.paid` before `applicant.registered` throws, so the message is retried).
- **Back-pressure.** `prefetch` bounds in-flight messages per consumer. Vendors get a shared per-second budget (Redis counter); 429s and timeouts leave work queued.
- **Priorities.** Jobs carry AMQP priority: bulk = 1, urgent = 9 (reissued admit card, centre cancellation run). The outbox relay also publishes higher priority rows first.

### Versioning rule

A new version may only **add** fields. Consumers parse with zod, which drops unknown fields, so a consumer on version N reads N+1. Consumers on N+1 read N through an **upcaster** (`registry[type].upcasters[N]`) that fills the new fields. Producers choose the version they emit (`SEAT_EVENT_VERSION=1|2` for `seat.assigned`), so old and new services can run side by side during a rollout. Scenario 17 checks this live by putting a v1 and a future v3 message on the broker next to normal v2 traffic.

## Event catalogue

| Type | v | Producer | Consumers | Data |
|---|---|---|---|---|
| `applicant.registered` | 1 | application | allocation, notify, results, portal | applicantId, name, phone, dateOfBirth, districtPrefs[3], needsGroundFloor, needsScribe, appliedAt, feeStatus, photoVersion |
| `applicant.photo_updated` | 1 | application | allocation | applicantId, photoVersion, photoKey |
| `fee.paid` | 1 | application | allocation, notify | applicantId, feeOrderId, amountPaise, phone |
| `fee.refunded` | 1 | application | notify | applicantId, feeOrderId, amountPaise, phone, reason |
| `seat.assigned` | 1 | allocation (old) | scanning, portal | applicantId, assignmentId, runId, centreId, district, shift, seatNo, rollNo, groundFloor, reason |
| `seat.assigned` | 2 | allocation | scanning, portal | v1 + centreName, centreAddress |
| `seat.unallocated` | 1 | allocation | portal | applicantId, runId, reason |
| `admitcard.issued` | 1 | allocation (cards-worker) | notify (v ≥ 2 = reissue notice), portal | applicantId, cardId, version, rollNo, centreId, centreName, shift, objectKey, issuedAt |
| `admitcard.revoked` | 1 | allocation (cards-worker) | portal | applicantId, cardId, version, reason |
| `sheet.ready` | 1 | scanning | scoring | sheetId, applicantId, rollNo, shift, answers (150 chars), imageKey, sha256, source MACHINE/MANUAL |
| `shift.sheets_complete` | 1 | scanning | scoring | shift, sheetCount, absentCount, flaggedCount |
| `answerkey.published` | 1 | scoring | application (objections) | shift, version, stage PROVISIONAL/FINAL, answers[150][], changes[{q, before, after, reason}] |
| `scores.batch` | 1 | scoring | results | normVersion, part, parts, entries[≤1000] (raw, correct, wrong, normalised, keyVersion, sheetId, explanation) |
| `scores.finalised` | 1 | scoring | results | normVersion, total, parts, reason, keyVersions, stats per shift |
| `result.batch` | 1 | results | portal, notify | revision, part, parts, entries[≤1000] (rank, normalised, selectedDepartment, explanation, changed) |
| `result.scheduled` | 1 | results | portal, notify | revision, publishAt, reason, total, parts, meritHash, normVersion |

## Jobs

| Queue | Type | Producer | Worker | Data | Idempotency |
|---|---|---|---|---|---|
| `allocation.jobs` | `job.allocation.run` | allocation API | allocation-worker (prefetch 1) | runId | run status DONE; whole run in one transaction under an advisory lock |
| `admitcard.jobs` | `job.admitcard.generate` | allocation API / worker | cards-worker | applicantId, reason | "bring this candidate's card in line"; a matching card is left alone |
| `scan.read.jobs` | `job.sheet.read` | scanning API | scan-reader | sheetId | sheet status must be RECEIVED |
| `scoring.jobs` | `job.scoring.score` | scoring API | scoring-worker | runId, sheetIds[≤500] | `scores` primary key (sheet, key version) |

## Department notifications (webhooks)

Departments are not on the broker. Results keeps an ordered `deliveries` stream per department and POSTs each entry to the department's URL:

```
POST <department webhook>
content-type: application/json
x-ph-signature: hex(HMAC-SHA256(department secret, raw body))
x-ph-delivery-id: <uuid>      (same on every retry)
x-ph-seq: <increasing number per department>

{ "deliveryId": "...", "seq": 12, "type": "selection.published" | "selection.revised",
  "department": "D07", "revision": 2, "reason": "...", "publishAt": "...",
  "selected": [{ "rollNo": "...", "applicantId": "...", "rank": 1, "normalised": 81.2 }],
  "added": [ids], "removed": [ids] }
```

**How a department verifies a notification:** compute HMAC-SHA256 over the exact raw request body with the shared secret and compare it (constant-time) with `x-ph-signature`. Reject on mismatch. De-duplicate on `x-ph-delivery-id`. Apply in `seq` order. A 2xx answer marks it delivered.

**Retries:** exponential back-off 10 s, 20 s, ... capped at 1 hour, for as long as it takes (an `ALERT` is logged after 8 failures). Per department, a failing entry blocks later ones so order is kept.

**Catch-up:** `GET /departments/{id}/feed?after=<seq>` (department login) returns every notification after `seq`, so a department that was down can pull what it missed. `GET /departments/{id}/selections` returns the current list.
