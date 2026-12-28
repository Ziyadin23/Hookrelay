# Hookrelay — Phase 0 Plan

Status: **approved 2026-12-07** (all open questions resolved with the proposed
defaults, plus the additions in §10).

This document proposes the folder structure, data model, API, and queue design.
Each decision says *why* and *what the alternative was*, so it can be defended in
an interview.

---

## 1. The big picture

```mermaid
flowchart LR
    Producer[Your app] -->|POST /v1/events| API
    subgraph Hookrelay
        API[API process<br/>NestJS] -->|1. one transaction:<br/>event + delivery rows| PG[(PostgreSQL<br/>source of truth)]
        API -->|2. enqueue job per delivery| Redis[(Redis<br/>BullMQ)]
        Redis --> Worker[Worker process<br/>NestJS, no HTTP server]
        Worker -->|read state / record attempt| PG
        Reconciler[Reconciler<br/>repeatable job] -->|re-enqueue stuck deliveries| Redis
        Reconciler --> PG
    end
    Worker -->|signed POST, 10s timeout| Receiver[Customer endpoint]
```

There are two processes, built from **one codebase** with two entry points:

- **API** (`src/main.ts`): validates, stores, enqueues, and responds right away. It
  never calls customer URLs.
- **Worker** (`src/worker.ts`): takes jobs from Redis, sends signed HTTP requests,
  records attempts, and schedules retries.

**Why split them?** A slow or hanging customer endpoint must never slow down
ingestion, and you can scale the two independently (e.g. 1 API, 5 workers).
**Why one codebase rather than a Nest monorepo or two repos?** They share the Prisma
schema, config, and domain code. A monorepo tool adds structure we don't need.

### The most important idea: Postgres is the truth, Redis is just a timer

Every delivery's state (`PENDING` / `SUCCEEDED` / `FAILED`, attempt count, next
attempt time) lives in Postgres. A BullMQ job is only a *reminder*: "check delivery
X, attempt N, at time T". So:

- If Redis loses data or a job goes missing, the **reconciler** finds `PENDING`
  deliveries whose `nextAttemptAt` is well in the past and enqueues them again.
  Nothing is lost.
- If the same job runs twice, the worker sees from Postgres that the attempt was
  already recorded and stops. Nothing is recorded twice.

The alternative is BullMQ's built-in `attempts` + `backoff`. That's less code, but
the retry state then lives only in Redis: the dashboard can't show "next attempt
at", replay gets awkward, and a Redis wipe loses in-flight retries. I'm choosing the
explicit design because it's easier to reason about and to explain.

---

## 2. Folder structure

```
.
├── src/
│   ├── main.ts                  # API entry point
│   ├── worker.ts                # Worker entry point (no HTTP server)
│   ├── app.module.ts            # API root module
│   ├── worker.module.ts         # Worker root module
│   ├── config/                  # env schema + validation (fails fast on boot)
│   ├── prisma/                  # PrismaService (connect/disconnect lifecycle)
│   ├── redis/                   # the Redis connection
│   ├── common/                  # pagination helpers, exception filter, decorators
│   ├── logging/                 # structured logs with request IDs
│   ├── crypto/                  # encrypting secrets and bot tokens at rest (ADR 0011)
│   ├── auth/                    # ApiKeyGuard, AdminGuard, key generation/hashing
│   ├── health/                  # /health (liveness), /health/ready (PG + Redis)
│   ├── applications/            # controller, service, DTOs
│   ├── endpoints/               # controller, service, DTOs
│   ├── events/                  # ingestion, idempotency, replay, test events
│   ├── stats/                   # GET /v1/stats
│   ├── queue/                   # the BullMQ queues; enqueues the attempt jobs
│   ├── delivery/
│   │   ├── delivery.processor.ts        # BullMQ worker: one job = one attempt
│   │   ├── delivery-attempt.service.ts  # one attempt: send it, record it
│   │   ├── http-sender.ts               # fetch + timeout
│   │   ├── classify.ts                  # success, retryable or permanent
│   │   ├── retry-policy.ts              # schedule + full jitter (pure function)
│   │   ├── retry-after.ts               # what a receiver asks us to wait (pure functions)
│   │   ├── reconciler.ts                # re-enqueues stuck PENDING deliveries
│   │   └── retention.ts                 # deletes old events
│   ├── signing/                 # sign() + verifyWebhook() (pure, no Nest)
│   ├── security/                # SSRF guard and name lookups (ADR 0009, 0012)
│   └── rate-limit/              # Redis token buckets and concurrency leases
├── prisma/
│   ├── schema.prisma
│   └── migrations/
├── test/                        # integration tests (real Postgres + Redis)
│   ├── helpers/                 # app factory, DB reset, mock receiver
│   └── *.e2e-spec.ts
├── dashboard/                   # Next.js dashboard, its own package and Dockerfile
├── scripts/                     # the demo, a demo receiver, worktree setup
├── loadtest/                    # load test and chaos test (docs/LOAD_TEST.md, CHAOS_TEST.md)
├── docker/                      # for the compose files: Caddy, backup, restore, checks
├── docs/
│   ├── PLAN.md                  # this file
│   ├── PROGRESS.md
│   ├── *.md                     # API, delivery, running, limitations, ...
│   └── adr/                     # short design records (Phase 6)
├── .github/workflows/           # CI, CodeQL, the chaos test once a week
├── Dockerfile                   # one file, a target for each container
├── docker-compose.yml           # Postgres + Redis; the `app` profile adds the rest
├── docker-compose.demo.yml      # the demo, one command
├── docker-compose.prod.yml      # everything on one server, behind Caddy (docs/deploy.md)
├── .env.example                 # every setting; .env.prod.example has a server's
├── CLAUDE.md
└── README.md
```

*Updated after Phase 8:* the tree shows the layout as it is now. Phase 0 proposed
a smaller one; `.github/workflows/` came in Phase 4, `dashboard/` in Phase 5,
`loadtest/` in Phase 6 and most of `docker/` in Phase 8.

**Tests:** unit tests sit next to the code (`retry-policy.spec.ts`), which is the
Nest default. Integration tests in `test/` run against real Postgres and Redis in a
separate `hookrelay_test` database. Mocking Prisma or BullMQ would test our mocks,
not our system, and the bugs that matter here (unique constraints, races, delayed
jobs) only show up against the real thing.

---

## 3. Data model (Prisma)

*This is the Phase 0 schema.* The current one is
[`prisma/schema.prisma`](../prisma/schema.prisma): since then it got Telegram
endpoints, secret rotation, test events, other indexes and more.

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

/// A tenant. Authenticates with an API key; we store only its SHA-256 hash.
model Application {
  id           String   @id @default(cuid())
  name         String
  apiKeyHash   String   @unique @map("api_key_hash")
  apiKeyPrefix String   @map("api_key_prefix") // e.g. "hr_3fA9k2", shown in UIs
  previousApiKeyHash   String?   @unique @map("previous_api_key_hash") // overlap of a rotation
  previousKeyExpiresAt DateTime? @map("previous_key_expires_at")
  previousKeyLastUsedAt DateTime? @map("previous_key_last_used_at") // at most once a minute
  createdAt    DateTime @default(now()) @map("created_at")
  updatedAt    DateTime @updatedAt @map("updated_at")

  endpoints Endpoint[]
  events    Event[]

  @@map("applications")
}

/// A destination URL owned by an application.
model Endpoint {
  id                  String    @id @default(cuid())
  applicationId       String    @map("application_id")
  url                 String
  description         String?
  secret              String    // "whsec_<base64>"; stored encrypted (ADR 0011)
  eventTypes          String[]  @map("event_types") // empty array = all types (§5.8: one exception)
  enabled             Boolean   @default(true)
  disabledReason      String?   @map("disabled_reason")
  disabledAt          DateTime? @map("disabled_at")
  consecutiveFailures Int       @default(0) @map("consecutive_failures")
  rateLimitPerSecond  Int?      @map("rate_limit_per_second") // null = unlimited
  createdAt           DateTime  @default(now()) @map("created_at")
  updatedAt           DateTime  @updatedAt @map("updated_at")

  application Application @relation(fields: [applicationId], references: [id], onDelete: Cascade)
  deliveries  Delivery[]

  @@index([applicationId, createdAt])
  @@map("endpoints")
}

/// An event (message) sent in by an application. Immutable once created.
model Event {
  id             String   @id @default(cuid())
  applicationId  String   @map("application_id")
  eventType      String   @map("event_type")
  payload        Json
  idempotencyKey String?  @map("idempotency_key")
  createdAt      DateTime @default(now()) @map("created_at")

  application Application @relation(fields: [applicationId], references: [id], onDelete: Cascade)
  deliveries  Delivery[]

  @@unique([applicationId, idempotencyKey]) // NULLs don't collide in Postgres
  @@index([applicationId, createdAt])
  @@map("events")
}

enum DeliveryStatus {
  PENDING
  SUCCEEDED
  FAILED // dead-letter: retries exhausted or permanent error
}

/// The lifecycle of ONE event going to ONE endpoint. (Not in the spec; see §3.1.)
model Delivery {
  id            String         @id @default(cuid())
  eventId       String         @map("event_id")
  endpointId    String         @map("endpoint_id")
  status        DeliveryStatus @default(PENDING)
  attemptCount  Int            @default(0) @map("attempt_count")
  nextAttemptAt DateTime?      @map("next_attempt_at") // null once finished
  lastError     String?        @map("last_error")
  isReplay      Boolean        @default(false) @map("is_replay")
  completedAt   DateTime?      @map("completed_at")
  createdAt     DateTime       @default(now()) @map("created_at")
  updatedAt     DateTime       @updatedAt @map("updated_at")

  event    Event             @relation(fields: [eventId], references: [id], onDelete: Cascade)
  endpoint Endpoint          @relation(fields: [endpointId], references: [id], onDelete: Cascade)
  attempts DeliveryAttempt[]

  @@index([status, nextAttemptAt]) // reconciler query
  @@index([eventId])
  @@index([endpointId, createdAt])
  @@map("deliveries")
}

enum AttemptOutcome {
  SUCCESS
  RETRYABLE_FAILURE
  PERMANENT_FAILURE
}

/// One row per HTTP attempt. Append-only history.
model DeliveryAttempt {
  id             String         @id @default(cuid())
  deliveryId     String         @map("delivery_id")
  attemptNumber  Int            @map("attempt_number") // 1-based
  outcome        AttemptOutcome
  statusCode     Int?           @map("status_code")     // null on timeout/network error
  responseTimeMs Int            @map("response_time_ms")
  responseBody   String?        @map("response_body")   // first 1 KB, for debugging
  error          String?        // "timeout after 10000ms", "ECONNREFUSED", ...
  createdAt      DateTime       @default(now()) @map("created_at")

  delivery Delivery @relation(fields: [deliveryId], references: [id], onDelete: Cascade)

  @@unique([deliveryId, attemptNumber]) // the DB enforces "never recorded twice"
  @@map("delivery_attempts")
}
```

### 3.1 Decisions worth explaining

- **The added `Delivery` table.** The spec lists Event and DeliveryAttempt. But one
  event fans out to N endpoints, and each of those has its *own* state: endpoint A
  may succeed while endpoint B is on retry 4. "Dead-letter" is a property of an
  (event, endpoint) pair, not of the event and not of a single attempt.
  `Delivery` is the current state, `DeliveryAttempt` is the history. Attempts reach
  their event and endpoint through their delivery, so those aren't stored twice.
- **API keys hashed with SHA-256, not bcrypt.** bcrypt is slow on purpose because
  passwords are low-entropy and guessable. Our keys are 32 random bytes, which
  can't be brute-forced, so a fast hash is safe. A fast hash is also
  *deterministic*, so we can look up `WHERE api_key_hash = sha256(key)` with a
  unique index. bcrypt's per-row salt would force a scan.
- **Signing secrets and bot tokens are encrypted, not hashed.** We need the actual
  value to sign and to send, so it can't be hashed. It is encrypted with a key
  from the environment before it is stored
  ([ADR 0011](adr/0011-encrypt-secrets-at-rest.md)).
- **cuid IDs.** URL-safe, collision-resistant, and they don't leak counts the way
  auto-increment integers do ("you're customer #12").
- **Idempotency.** Postgres enforces a unique `(applicationId, idempotencyKey)`.
  For the 24h window, before inserting we clear the key from any matching event
  older than 24h, then insert. If two identical requests race, the loser gets a
  unique-violation error, and we catch it and return the winner's event. *The
  database prevents duplicates. App code that checks first and inserts second has
  a race.*
- **Cascading deletes.** Deleting an endpoint deletes its delivery history. That's
  simpler than soft-delete, and fine for this project.

---

## 4. API

Apart from the health checks and `/docs`, which need no key, all routes are under
`/v1` (so a breaking change can ship as `/v2` later), use JSON, and authenticate
with `Authorization: Bearer <key>`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/health` | none | Liveness: the process is up |
| GET | `/health/ready` | none | Readiness: Postgres and Redis reachable |
| POST | `/v1/applications` | admin | Returns the plaintext API key **once** |
| GET | `/v1/applications` | admin | Paginated |
| GET | `/v1/applications/:id` | admin | |
| POST | `/v1/applications/:id/rotate-key` | admin | Issues a new key; the old one stops working at once, or keeps working for the body's `keepOldKeyHours` (0 to 168) *(addition; overlap: #161)* |
| PATCH | `/v1/applications/:id` | admin | Rename |
| DELETE | `/v1/applications/:id` | admin | Cascades |
| POST | `/v1/endpoints` | app | Returns the endpoint, including its secret |
| GET | `/v1/endpoints` | app | Paginated; secret omitted |
| GET | `/v1/endpoints/:id` | app | Secret omitted |
| GET | `/v1/endpoints/:id/secret` | app | Get the signing secret |
| POST | `/v1/endpoints/:id/secret/rotate` | app | New secret; old one valid for 24h *(addition, Phase 3)*. One atomic `UPDATE`; a second rotation inside the overlap replaces the old secret (only one is kept) *(#84)* |
| GET | `/v1/endpoints/:id/deliveries` | app | `?status=FAILED` = this endpoint's dead-letter view *(addition, Phase 3)*. `hasNewerDelivery` on each row: the event was delivered to this endpoint again later, whatever the filter or page shows *(#74)* |
| PATCH | `/v1/endpoints/:id` | app | url, description, eventTypes, enabled, rateLimitPerSecond. Re-enabling clears `disabledReason` and resets the failure counter |
| DELETE | `/v1/endpoints/:id` | app | |
| POST | `/v1/endpoints/:id/test` | app | A test event, to this endpoint only, whatever types it is subscribed to. `202` with the event and its delivery, `409` if the endpoint is disabled; counts against the ingestion limit *(addition, #126)* |
| POST | `/v1/endpoints/:id/replay` | app | Body `{since, cursor?}`. Delivers again what this endpoint missed since then, a batch of events per call: `202 {replayed, nextCursor}`, `409` if the endpoint is disabled *(addition, #127)* |
| POST | `/v1/events` | app | `Idempotency-Key` header. `202` new, `200` + `Idempotent-Replayed: true` repeat, `429` + `Retry-After` over the application's ingestion limit *(addition, hardening)* |
| GET | `/v1/events` | app | Paginated, `?eventType=` filter |
| GET | `/v1/events/:id` | app | Event plus per-endpoint delivery status |
| GET | `/v1/events/:id/attempts` | app | Full attempt history (for the dashboard) |
| POST | `/v1/events/:id/replay` | app | New delivery to each endpoint whose delivery FAILED |
| POST | `/v1/events/:id/endpoints/:endpointId/replay` | app | New delivery to one endpoint, any status |
| POST | `/v1/events/:id/endpoints/:endpointId/retry` | app | Brings forward the next attempt of a waiting delivery: `202` with the delivery, `409` if none is waiting or the endpoint is disabled, `503` if Redis doesn't confirm it *(addition, #128)* |
| GET | `/v1/stats` | app | `?hours=` 1 to 168 (default 24): for the deliveries created in that time, counts (total and per time bucket), p50/p95 time to success, and the endpoints that are failing or were disabled by Hookrelay; also since when a delivery has waited for its first attempt. `503` if a query exceeds 2 s, or if 3 are already being computed *(addition, #132)* |
| GET | `/docs` | none | OpenAPI (Phase 4) |

**Two kinds of key.** The spec doesn't say who creates applications. An app's own
key can't, because no key exists before the app does. So I'm proposing an
`ADMIN_API_KEY` env var (compared in constant time) for `/v1/applications`, and app
keys (`hr_<base64url 32 bytes>`) for everything else. *(Open question 2.)*

**Ownership checks** are built into every query: `where: { id, applicationId }`.
Another tenant's resource returns **404, not 403**, so callers can't even find out
that it exists.

*Added in hardening (#42):* an ID in the path that can't be one of ours (anything
but 1 to 64 letters, digits, `_` and `-`) is a 404 too, without asking the
database. Asking it was worse than useless: an ID with a NUL in it makes Postgres
fail, and that used to answer 500.

**Pagination is cursor-based:** `?limit=50&cursor=<nextCursor>` returns
`{ data, nextCursor }`, ordered by `createdAt desc, id desc`. Offset pagination
(`?page=3`) gets slower as the table grows, and it skips or repeats rows when new
events arrive between page loads. Events are an append-heavy table, which is
exactly where offset pagination breaks.

*Changed in hardening (#45):* the cursor was first the `id` of the last row, and
it is now an opaque position, the `(createdAt, id)` of the last row. With a row
id, a cursor whose row had been deleted found no position, and the list ended
early while rows remained. A position doesn't need its row. A malformed cursor is
a 400. See [ADR 0007](adr/0007-cursor-pagination.md).

**Event validation:** `eventType` matches `^[a-zA-Z0-9_.-]{1,100}$`, the payload is
any JSON object, and the request body is capped at 256 KB.

*Added in hardening (#41, #42):* the payload is kept exactly as sent. It is read
by `@EventBody()` and not by the global `ValidationPipe`, which treats the body as
a graph of DTOs and drops keys such as `constructor`. Input Postgres can't store
is refused with a 400 that says where, not cleaned up: nesting deeper than 64
levels, a NUL or an unpaired surrogate in a string or key, a `__proto__` key, a
number out of range such as `1e999`. A 5xx would make a producer retry the same
event for ever.

---

## 5. Queue and delivery design

### 5.1 Ingestion: `POST /v1/events`

1. Auth → take a token from the application's ingestion bucket (`429` over the
   limit, see below) → validate.
2. **In one DB transaction:** insert the `Event` and a `Delivery` row for every
   enabled endpoint of this app that subscribes to the type
   (`eventTypes` is empty or contains it; §5.8 has the one exception).
3. **After commit:** `queue.addBulk` one job per delivery,
   `{ deliveryId, attemptNumber: 1 }`, no delay.
4. Respond `202` with the event.

If step 3 fails (Redis down, process crash), the event is still stored safely and
the reconciler enqueues it within about a minute. This is the
**"dual write" problem**: you can't update Postgres and Redis atomically. The fix is
to make Postgres the truth and Redis rebuildable from it, a lightweight version of
the *transactional outbox* pattern.

Fan-out happens in the API transaction, not in a separate "fan-out job", because
it's just a few inserts, and doing it atomically with the event means there's never
an event without its deliveries.

*Added in hardening (#38):* **an ingestion rate limit per application.** One
application with a runaway retry loop could use up all of the API's capacity. A
token bucket per application (Redis, one Lua script, the same shape as §5.6)
allows `INGEST_RATE_LIMIT_PER_SECOND` events a second (default 100, also the burst
size, `0` = off). Over it, the API answers `429` with `Retry-After`. Unlike the
delivery bucket it never goes into debt, because an HTTP request can't wait for a
reserved slot. It **fails open**: if Redis errors or takes more than 100 ms, the
event is accepted, because ingestion has to work without Redis (the paragraph
above). See [ADR 0010](adr/0010-ingest-rate-limit-fail-open.md).

*Added in hardening (#43, #55):* **deletes during ingestion.** An endpoint can be
deleted between the transaction's read of the endpoints and its insert of their
deliveries. The insert then fails on the foreign key, so the transaction runs once
more (the deleted endpoint is gone from the new read). The alternative,
`SELECT … FOR SHARE` on the endpoint rows, writes to every endpoint row on every
event: the hot row the load test found. If the whole application was deleted in
the meantime, the answer is 401, like an unknown key.

### 5.2 Worker: one BullMQ job = one attempt

Queue `deliveries`, job ID `${deliveryId}_${attemptNumber}`. BullMQ ignores a job
whose ID already exists, so enqueuing twice is harmless.

```
process({ deliveryId, attemptNumber }):
  load delivery + endpoint + event
  if delivery.status != PENDING or delivery.attemptCount != attemptNumber - 1:
      return                                    # stale/duplicate job → no-op
  if endpoint disabled: mark FAILED ("endpoint disabled"); return
  take an endpoint slot (a Redis lease, at most ENDPOINT_MAX_CONCURRENCY at once):
      none free: move job to delayed (random T/4 .. T); stop       # not an attempt
  if rate limiter has no token: give slot back; move job to delayed (+wait); stop  # not an attempt
  result = send signed request (10s timeout)
  give the slot back                            # before recording, not after
  outcome = classify(result)
  ONE TRANSACTION:
      insert DeliveryAttempt(deliveryId, attemptNumber, ...)   # unique constraint
      update Delivery WHERE attemptCount = attemptNumber - 1   # optimistic lock
          SUCCESS                      → SUCCEEDED; endpoint.consecutiveFailures = 0
          PERMANENT or last attempt    → FAILED;    endpoint.consecutiveFailures += 1
                                                    (auto-disable at N, at once on 410)
          RETRYABLE                    → nextAttemptAt = now + jitter(schedule[n])
                                                           + Retry-After (24h at most)
  after commit, if retrying: enqueue { deliveryId, attemptNumber + 1 } with that delay
```

**Crash safety, case by case:**

| Crash point | What happens | Result |
|---|---|---|
| Before the HTTP call | BullMQ notices the lock expired ("stalled") and reruns the job | Fine |
| After the HTTP call, before the DB commit | Job reruns and **sends again** | Receiver may get a duplicate (that's at-least-once). Attempt recorded once |
| After the DB commit, before enqueuing the retry | No job exists, but the DB says PENDING with `nextAttemptAt` in the past | Reconciler re-enqueues |
| After the HTTP call, Postgres refuses the record *(added in #82)* | The delivery is unchanged. The job is not failed (BullMQ would send again at once): it is put back in the queue to wait 5s, doubling up to 10 min, and an error is logged | Receiver gets a paced duplicate per wait, not five sends every 30s |
| Two workers somehow run the same attempt | The second commit hits the unique constraint / optimistic lock and rolls back | Recorded once |
| While holding an endpoint's slot *(added in hardening)* | The slot is a lease that expires on its own, `DELIVERY_TIMEOUT_MS` + 5s after it was taken | The endpoint is short of a slot for at most that long |

This table is also the answer to **"why not exactly-once?"** There's always a gap
between "receiver processed it" and "we know it did". If we crash in that gap, we
must either resend (risking a duplicate) or not (risking a loss). We pick the
duplicate, and receivers deduplicate on `webhook-id`, which is the event ID and
stays the same across retries.

*Added in hardening (#44):* the **slot comes before the rate-limit token**, and it
is **given back as soon as the send is over, before the attempt is recorded**. (`T`
above is `DELIVERY_TIMEOUT_MS`.)

- With the slot first, a job that finds the endpoint full has spent nothing, so
  being put back again and again costs the rate limiter nothing. With the token
  first, the job would spend one on a send that doesn't happen.
- A job told to wait for a token gives its slot back first, so nobody sleeps on a
  slot. When it wakes it asks for a slot again, and it keeps its reservation
  (`rateLimitReservation`): it takes a slot but no second token. A job whose slot
  has not come yet goes back to sleep before it asks for anything (5.6, #90).
- Releasing before recording means a slow database can't hold up the endpoint's
  next attempt.
- If Redis fails while taking the slot, the job fails and BullMQ retries it, like
  a failing token bucket. If giving the slot back fails, it is only logged: the
  lease expires by itself.

See §5.9 for the lease itself and [ADR 0008](adr/0008-endpoint-concurrency-leases.md).

### 5.3 Response classification

| Result | Outcome |
|---|---|
| 2xx | SUCCESS |
| 408, 429, 5xx, timeout, DNS/connection error | RETRYABLE |
| other 4xx | PERMANENT (the receiver rejected it, and retrying won't help) |
| 3xx | PERMANENT, redirects not followed *(open question 4)* |

We use `fetch` with `AbortSignal.timeout(10_000)` and `redirect: 'manual'`.

*Changed in hardening (#37):* Phase 0 used Node 22's built-in `fetch`, "so no HTTP
library is needed". But a built-in `fetch` connection can't be told how to resolve
the host name, and the SSRF guard needs exactly that (§10). Requests now go through
`fetch` and an `Agent` from `undici`, the library Node's `fetch` is built on. The
`Agent`'s `connect.lookup` resolves the name once and refuses private addresses, so
the connection goes only to addresses that were checked. undici 8 needs Node 22.19
or newer, so `engines` says so. See [ADR 0009](adr/0009-ssrf-dns-pinning.md).

### 5.4 Retry schedule with full jitter

Configured as `RETRY_SCHEDULE="5s,5m,30m,2h,5h,10h"`: the delays *after* attempts
1–6, so attempt 1 is immediate and there are 7 attempts in total. Full jitter means
`actualDelay = random(0, scheduledDelay)`.

**Why jitter at all?** If an endpoint is down for 10 minutes, thousands of
deliveries fail at nearly the same moment. Without jitter they all retry at the
same moment too, and knock it over again just as it recovers (the
*thundering herd*). Jitter spreads them out.
**Consequence to be aware of:** full jitter makes the *average* delay half the
scheduled one, so the expected total retry window is about 8.7h instead of 17.5h,
and any single retry could fire almost immediately. *(Open question 5.)*

*Added in #129:* a retryable answer can name a time, with `Retry-After` (seconds
or an HTTP date) or Telegram's `parameters.retry_after`. The next attempt waits
`min(asked, 24h) + jitter(schedule[n])`: the sum, so that it is never early and
deliveries told the same thing don't come back together
([ADR 0004](adr/0004-full-jitter.md)). `nextAttemptAt` and the job's delay come
from that one number. The schedule alone decides how many attempts there are,
and only the delivery that was told waits, not the whole endpoint.

### 5.5 Reconciler

This is a BullMQ *job scheduler* (repeatable job) that runs every 30s in the worker.
BullMQ makes sure only one worker runs each tick, even with 5 workers. It runs:
`SELECT … WHERE status = 'PENDING' AND next_attempt_at < now() - interval '1 minute'`
and enqueues each match (the deterministic job ID makes this safe). Redis runs with
AOF persistence (`appendonly yes`), so the reconciler is a safety net, not the
normal path.

*Changed after Phase 3 (#2):* overdue doesn't mean lost. A delivery can be overdue
while its job still waits in Redis, because of queue lag or a rate limit. Re-reading
the oldest 500 rows every tick let such a backlog hide the deliveries that really
lost their job. Now the reconciler asks BullMQ whether each job exists, re-adds only
the missing ones, and pages through the overdue rows with a `(next_attempt_at, id)`
cursor. One tick reads at most 20 batches, and the next tick continues from there.

*Changed in hardening (#40):* the job scheduler itself lives only in Redis, so a
Redis wipe took the reconciler with it, at the moment it was needed most. Every
worker now creates the reconcile and cleanup schedulers at startup and checks again
every 60s (`JobSchedulerKeeper`), re-creating one that went missing and logging a
warning. A scheduler that exists is left alone.

### 5.6 Per-endpoint rate limiting: Redis token bucket

The key `ratelimit:{endpointId}:{rate}` stores `{tokens, lastRefill}`. A Lua script refills
`rate × elapsed`, caps at `rate` (so the burst equals one second's worth), and takes
a token or returns how many ms to wait. **Why Lua?** It runs atomically inside
Redis, so two workers can't both read "1 token left" and both take it. When no
token is available, the job is moved back to delayed (`job.moveToDelayed` +
`DelayedError`) and **doesn't count as an attempt**.

*Changed after Phase 3 (#3):* a job that finds no token now **reserves** the next
one. The bucket goes negative, so waiting jobs get slots in line (1/rate, 2/rate, ...
seconds away) instead of the same short wait. The job is marked
`rateLimitReserved` and sends without taking another token when it wakes. Before
this, a backlog of N jobs all woke together and retried every 1/rate seconds,
which cost O(N) Postgres and Redis calls per round and sent in random order.

*Changed in #90:* a reservation was a promise made once, and a job sleeps until its
slot with nothing waking it in between: that is what makes a waiting backlog cost
nothing. So a backlog went on at the pace of the limit in force when it reserved,
whatever happened to the limit. Measured: after a limit of 10/s was lowered to 1/s,
the waiting deliveries still went at 10/s, and a new event queued behind the whole
old debt (the debt is in tokens, repaid at the new, slower rate). Now the
reservation is `{ rate, until }` in the job's data, and it only counts under the
rate it was made at; the bucket's key includes the rate, so a changed limit starts
a fresh bucket and no debt is counted twice. When a job wakes at its slot, the run
that happens anyway reads the endpoint again. Same rate: it sends with the token it
holds. A different rate: it drops the reservation and takes a token at the current
one, so a lowered limit holds the backlog back, and new events don't wait behind the
old debt. No limit any more: it sends. Endpoint disabled: the delivery is
dead-lettered. A job woken before its slot (clock skew between workers, a promoted
job) goes back to sleep for the rest.

What this does **not** do: a raised or removed limit does not hurry a backlog that is
already waiting. Its jobs are asleep until their reserved slots, so it drains at the
old pace; deliveries that arrive after the change use the new limit at once. A
disabled endpoint's waiting deliveries are likewise dead-lettered as their slots
come, not at once. Not taken: waking every waiting job now and then to look at its
endpoint again (a Postgres read per waiting job per interval, for as long as the
backlog lasts: a Telegram endpoint at 1 message a second, fed at the default 100
events a second, collects about 360,000 waiting jobs an hour, which at one look
every 30 s is 12,000 wake-ups a second), and capping how far ahead a job may reserve
(the part of the backlog beyond the cap would take again every round, which is the
herd above). What would make raising, removing and disabling prompt too is to wake
the jobs when the limit changes instead of on a timer: a PATCH that changes
`rateLimitPerSecond` or `enabled` starts a one-off job that pages the endpoint's
PENDING deliveries and promotes their delayed jobs, a cost paid once per change.
Not built yet.

### 5.7 Signing (Standard Webhooks)

- Headers: `webhook-id` = event ID, `webhook-timestamp` = Unix seconds *of this
  attempt*, and `webhook-signature` = `v1,<base64 HMAC-SHA256(key, "${id}.${ts}.${body}")>`.
- The secret format is `whsec_<base64>`, and the HMAC key is the base64-decoded
  bytes. That's what the Standard Webhooks spec says, so receivers can also use the
  official `standardwebhooks` libraries. *(It differs slightly from "HMAC(secret, …)"
  in our spec, where the key would be the literal string.)*
- Body (what gets signed and sent): `{"id","type","timestamp","data": <payload>}`.
  The receiver needs to know the type, and an envelope is what Standard Webhooks
  recommends.
- `verifyWebhook(secret, headers, rawBody, { toleranceSec: 300 })` uses a
  constant-time compare, rejects timestamps more than 5 min old **or in the
  future**, and accepts multiple space-separated signatures (which supports secret
  rotation).

### 5.8 Auto-disable

When a delivery ends as FAILED, we atomically increment
`endpoint.consecutiveFailures` and read back the new value. If it's ≥
`ENDPOINT_DISABLE_THRESHOLD` (default 5), we set `enabled=false`, `disabledAt`, and
`disabledReason = "Auto-disabled after 5 consecutive failed deliveries"`. Any
SUCCEEDED delivery resets the counter to 0. This counts failed *events*
(deliveries), not individual attempts, as the spec says.

*Added in #129:* an HTTP endpoint that answers **410 Gone** is disabled in the
same transaction, whatever the counter says, with a reason that names the 410.
The update only matches while the endpoint still has the URL that answered, so a
late 410 from an old URL can't disable one that was fixed and re-enabled.

*Added in #158:* the transaction that disables an endpoint also stores an event
`hookrelay.endpoint.disabled` and its deliveries, to the endpoints that name that
type (an empty `eventTypes` does not include it). The jobs are added after the
commit. The disabling and the event are behind a savepoint, so that a failure to
store the event can't cost the record of the attempt
([ADR 0016](adr/0016-an-event-when-an-endpoint-is-disabled.md), deviation 55).

### 5.9 Per-endpoint concurrency limit: leases in Redis

*Added in hardening (#44).* All deliveries share one queue, and a job holds a worker
slot until the receiver answers or the 10s timeout runs out. A receiver that accepts
connections and never answers holds a slot for the whole timeout on every attempt, so
a burst of events for it makes every other application's deliveries wait behind it.
In the end-to-end test (5 worker slots, a 2s timeout, 12 events for a hung receiver), an event
for a healthy receiver took 3,955 ms. With the limit it takes about 40 ms.

`ENDPOINT_MAX_CONCURRENCY` (default 5) caps how many attempts to one endpoint are in
flight at once, counted across every worker. The slots are **leases** in a Redis
sorted set, `hookrelay:inflight:{endpointId}`: each member is a unique token, and its
score is the time the lease expires, by Redis's clock. One Lua script drops the
expired leases, refuses if the limit is reached, and otherwise adds one (one script
for the same reason as §5.6: two workers must not both take the last slot). Giving a
slot back is a single `ZREM`. A lease lasts the delivery timeout plus 5s, so a worker
that crashes mid-send costs the endpoint a slot for a while, but never for good, as a
plain `INCR` / `DECR` counter would.

A job that finds its endpoint full isn't failed and uses no attempt. It is moved to
delayed, like the rate-limit wait, for a random time between a quarter of the timeout
and the whole timeout, and then looks again. The price: waiting jobs poll, and an
endpoint's throughput is about the limit divided by its response time. See
[ADR 0008](adr/0008-endpoint-concurrency-leases.md). Each time it is put back, a
job also goes one BullMQ priority level down, so that a backlog doesn't stand in
front of other work ([ADR 0015](adr/0015-a-backlog-goes-last.md), deviation 53).

---

## 6. Configuration (`.env.example`)

```
NODE_ENV=development
PORT=3000
DATABASE_URL=postgresql://hookrelay:hookrelay@localhost:5432/hookrelay
REDIS_URL=redis://localhost:6379
ADMIN_API_KEY=change-me-to-a-long-random-string-at-least-32-chars   # a placeholder: startup refuses it
RETRY_SCHEDULE=5s,5m,30m,2h,5h,10h
DELIVERY_TIMEOUT_MS=10000
ENDPOINT_DISABLE_THRESHOLD=5
WORKER_CONCURRENCY=10
LOG_LEVEL=info
```

These are validated at boot with `class-validator`, the same library Nest already
uses for request DTOs, so we have one validation library rather than two. A bad
value crashes startup with a clear message instead of failing later.

*Changed in hardening (#47):* the placeholder key in `.env.example` is long enough to
pass the length check, so `cp .env.example .env` followed by a forgotten edit used to
run with an admin key that anyone can read in the repository. Startup now refuses a
key that starts with `change-me`.

This is the Phase 0 list. Later phases added `ALLOW_PRIVATE_URLS`,
`EVENT_RETENTION_DAYS`, `INGEST_RATE_LIMIT_PER_SECOND`, `ENDPOINT_MAX_CONCURRENCY`,
`MAX_ENDPOINTS_PER_APPLICATION` and `DATABASE_POOL_SIZE`, #123
`SECRETS_ENCRYPTION_KEY` and `SECRETS_ENCRYPTION_KEY_PREVIOUS`, and the dashboard
`HOOKRELAY_API_KEY`, `DASHBOARD_PASSWORD` and `DASHBOARD_LOGIN`;
`.env.example` is the current list. Startup refuses a missing or malformed encryption
key, the placeholder included.

---

## 7. Libraries

| Need | Choice | Why |
|---|---|---|
| Framework | NestJS 12 | Per spec (latest stable) |
| Language | TypeScript 6.0 (strict) | Not 7.0: Nest CLI 12 and ts-jest still require TS < 7 |
| ORM | Prisma 7.10 + `@prisma/adapter-pg` | Per spec. Not the 8.0 release candidate that npm currently tags `latest` |
| Queue | BullMQ 6 + `@nestjs/bullmq` | Per spec; delayed jobs, stalled-job recovery, job schedulers |
| Validation | class-validator / class-transformer | Nest default |
| Health | Hand-written controller (~40 lines) | Terminus 12 changed its API and would only replace about 40 lines |
| HTTP out | `fetch` + `Agent` from `undici` | The built-in `fetch` can't be told how to resolve a host name, and the SSRF guard needs that (§5.3). Phase 0 used the built-in one, with no dependency |
| Tests | Jest + Supertest | Per spec |
| Lint/format | oxlint (type-aware) + Prettier | Nest 12's default (it replaced ESLint) |
| Logging | `nestjs-pino` (Phase 4) | Structured JSON, request IDs |

---

## 8. Deviations from the spec

1. **Added a `Delivery` table** (§3.1): needed for dead-letter state and replay.
2. **Added an admin key** for application management (§4): the spec doesn't say who
   creates applications.
3. **Attempts link to a delivery** rather than storing event and endpoint directly
   (you can still get both through it). Added `outcome` and a truncated
   `responseBody`.
4. **Signing key = base64-decoded `whsec_` secret**, per Standard Webhooks (§5.7).
5. **Delivered body is an envelope** `{id, type, timestamp, data}` (§5.7).

Changes made during Phase 1, for tooling reasons:

6. **NestJS 12 is ESM-only**, so the project is ESM (`"type": "module"`, imports
   end in `.js`). Jest still works, in native ESM mode
   (`node --experimental-vm-modules`). Nest 12's scaffold now defaults to Vitest,
   but the spec says Jest.
7. **oxlint instead of ESLint**, and **no `@nestjs/terminus`** (see §7).
8. **The scaffold's `@nestjs/observe`** (hosted telemetry) **and `@nestjs/mau`**
   (hosted deploys) **were removed.** Neither is in the spec, and both are
   third-party services.
9. **Added `src/redis/`**, a shared ioredis client, used for readiness now and for
   rate limiting in Phase 3.

Changes made during Phase 2:

10. **The queue producer lives in `src/queue/`**, not `src/delivery/`. The API needs
    to enqueue but must not load the worker's consumers. `DeliveryWorkerModule` is
    imported only by `WorkerModule`.
11. **Two kinds of failure.** If a *receiver* fails, the attempt is recorded and the
    job completes. If *our own* processing fails (e.g. Postgres unreachable), the
    job throws and BullMQ retries it (5 tries, exponential backoff from 1s).
    Finished and failed jobs are removed from Redis immediately (Postgres keeps the
    history), so the reconciler can always re-add a missing job under the same ID.
    *Exception (#82):* if Postgres refuses the record **after** the request was
    sent, the job does not throw, because every BullMQ retry would send again. It
    is put back in the queue to wait (5s, doubling up to 10 min) and an error is
    logged. See ADR 0005.
12. **The reconciler runs on its own `maintenance` queue** with a BullMQ job
    scheduler, every 30s. It picks up PENDING deliveries more than 60s overdue.
13. **Phase 2 doesn't retry yet:** the first failed attempt ends the delivery as
    FAILED. Outcomes are already classified as RETRYABLE or PERMANENT, so Phase 3
    only has to act on them.
14. **`fetch` refuses "bad ports"** (1, 25, ...) by itself: a small extra SSRF
    protection that comes free. (Still true since #37: undici's `fetch`, which sends
    our requests now, has the same list.)

Changes made during Phase 3:

15. **Single-endpoint replay** works for any enabled endpoint of the application,
    including one created after the event (backfill). It is refused with 409 while
    a delivery of that event to that endpoint is still PENDING, or when the
    endpoint is disabled. `POST /events/:id/replay` lists any disabled endpoints
    it skipped.
16. **Blocked URLs:** an attempt the SSRF guard blocks at send time is recorded as
    `PERMANENT_FAILURE` with `error: "Blocked: ..."`. No request is sent.
17. **The rate-limit wait** uses BullMQ's `moveToDelayed` + `DelayedError` on the
    same job, so it doesn't count as an attempt or as a BullMQ retry.
18. **`endpoints.event_types` now defaults to `'{}'`.** Prisma leaves list columns
    without a default, and a NULL row silently matched no events.

Changes made during Phase 4:

19. **One Dockerfile with three targets** (`api`, `worker`, `migrate`) instead of
    separate Dockerfiles: they share every build step, so one file can't drift.
20. **No artificial shutdown delay:** readiness flips to 503 at the start of
    shutdown, but the API doesn't wait N seconds before closing. Behind
    Kubernetes you'd add a preStop sleep so the load balancer notices first.

Changes made during Phase 5:

21. **Endpoint `type`** (HTTP | TELEGRAM), immutable after creation; `url` is now
    nullable (HTTP only); `telegramBotToken`/`telegramChatId` (TELEGRAM only).
    Telegram requests aren't signed: Telegram authenticates us by the token.
22. **Dashboard = one application's view.** Configured with that application's
    API key on the server side, not a login system. (A password in front of it
    came later: 42.)
23. **`GET /v1/events` returns `deliveryCounts`,** so the dashboard shows failures
    at a glance without one request per event. The counts cover every delivery
    row, replays included.

Changes made during Phase 6:

24. **k6 runs from its container image,** not a local install.
    `loadtest/cluster.ts` (node:cluster) runs N API processes on one port, only
    to measure scaling on one machine; production scales with containers.
25. **Fixed during load testing:** the endpoint failure-streak reset is now
    conditional (see LOAD_TEST.md).
26. **The Phase 4 retention job was built late** (issue #10): hourly `cleanup` job
    (first on the `maintenance` queue, and since #25 on its own `retention` queue,
    see 27), `EVENT_RETENTION_DAYS`, batched deletes, events with a PENDING delivery
    are kept.

Changes made during hardening (after Phase 6):

27. **The retention purge has its own `retention` queue** (#25). The maintenance
    worker runs one job at a time, so a long purge delayed every reconcile tick
    behind it.
28. **The API's Redis connections have no offline queue** (#26, #38), set with
    `enableOfflineQueue: false`. A command sent while Redis is down is rejected at
    once, instead of waiting in memory for minutes and being sent as a burst later.
    The worker keeps the default: its token bucket needs an answer.
29. **Postgres enforces the purge's limits** (#32, #36). Batches of 100 events;
    `FOR UPDATE SKIP LOCKED`, so an event that is locked at that moment (a replay
    being inserted) is skipped until the next run; `SET LOCAL lock_timeout` (1s) and
    `statement_timeout` (15s), because Prisma's transaction timeout is only a
    client-side timer and leaves the locks held. A batch that times out is retried
    at half the size.
30. **HTTP out uses `undici`** (#37, §5.3, [ADR 0009](adr/0009-ssrf-dns-pinning.md)).
    The SSRF guard moved into the connection, so DNS rebinding no longer works.
    Node 22.19 or newer.
31. **An ingestion rate limit per application** (#38, §5.1,
    [ADR 0010](adr/0010-ingest-rate-limit-fail-open.md)). It fails open.
32. **A concurrency limit per endpoint** (#44, §5.9,
    [ADR 0008](adr/0008-endpoint-concurrency-leases.md)).
33. **The reconcile and cleanup schedulers re-create themselves** after Redis loses
    its data (#40, §5.5).
34. **The cursor is an opaque keyset position** (#45, §4,
    [ADR 0007](adr/0007-cursor-pagination.md)).
35. **Payloads are kept as sent, and input that can't be stored is refused**
    (#41, #42, §4). A path ID that can't be ours is a 404. A Postgres data exception
    (SQLSTATE class 22) that gets past validation answers 400, not 500.
36. **Deletes while a request runs** (#43, #55, #58, §5.1). Ingestion and the replay
    of failed endpoints retry once when an endpoint is deleted in between. A replay
    to one endpoint that was just deleted answers 404, and a deleted application
    answers 401. A replay no longer lists a just-deleted endpoint as disabled.
37. **Startup checks** (#47): a placeholder admin key is refused, and a warning is
    logged when `ALLOW_PRIVATE_URLS=true` runs with `NODE_ENV=production`.
38. **Indexes for the list filters** (#57), measured first:
    [perf/list-filter-indexes.md](perf/list-filter-indexes.md).
39. **Replayed history is labelled, not hidden** (#74). Counts and filters keep
    covering every delivery row. The API adds `hasNewerDelivery` to an endpoint's
    deliveries, with one query per page on the `deliveries.event_id` index, and
    the dashboard tags a failed row with a newer delivery as "replayed".

Changes made during Phase 7:

40. **A test event for one endpoint** (#126): `POST /v1/endpoints/:id/test` stores
    an event with a single delivery, to that endpoint, and from there it is an
    ordinary delivery. The new column `events.is_test` marks it, and every event
    the API returns has `isTest`. A column and not a reserved type name, because
    anyone may send an event of any type. It counts against the ingestion limit.
41. **Customers' host names are resolved with c-ares** (#125,
    [ADR 0012](adr/0012-resolve-host-names-with-c-ares.md)), not with
    `dns.lookup`. That runs on libuv's thread pool, 2 lookups at a time, so two
    names whose server never answered stalled every other delivery. A lookup
    gives up after 5 s. `ALLOW_PRIVATE_URLS=true` keeps the system resolver.
42. **The dashboard has a login** (#130, [ADR 0014](adr/0014-dashboard-login.md)):
    one password and a signed cookie the server stores nothing for, checked in
    `lib/api.ts` in front of every call to the API. Without `DASHBOARD_PASSWORD` it
    shows no data; `DASHBOARD_LOGIN=off` switches the login off. No user accounts
    and no new dependency.
43. **Replaying everything an endpoint missed** (#127,
    [ADR 0013](adr/0013-replay-missed-in-bounded-calls.md)):
    `POST /v1/endpoints/:id/replay` with `{since, cursor?}`. One call looks at the
    next 500 events of the application, oldest first, and makes a new delivery of
    each one the endpoint subscribes to whose latest delivery to it `FAILED`, or
    that has none. Test events are never replayed, nor is an event that says
    this endpoint was disabled (#179). One short transaction: the
    endpoint row is locked first (`FOR NO KEY UPDATE`), so two calls at once
    don't send twice, and events the retention purge is deleting are skipped
    (`FOR KEY SHARE SKIP LOCKED`). The jobs are queued after the commit.
44. **`Retry-After` and `410 Gone`** (#129, Standard Webhooks asks for both). A
    retry waits as long as the receiver asked plus our jittered delay (§5.4); a
    410 disables an HTTP endpoint at once (§5.8). The plan had neither.
45. **Retrying a waiting delivery now** (#128):
    `POST /v1/events/:id/endpoints/:endpointId/retry` brings forward the next
    attempt of a delivery that is waiting for a retry. No attempt is added and
    the schedule stays. Redis goes first (the job is added if missing, then
    promoted), and only then is `nextAttemptAt` set to now, unless that attempt
    has been recorded meanwhile. Had Postgres gone first and Redis failed, the
    row would say "due now" while the job still slept, and the reconciler would
    leave it alone. The plan had nothing between waiting and replaying.
46. **Try it with one command** (#131): `docker-compose.demo.yml` runs everything,
    plus a `demo` service (`scripts/demo.ts`, a fourth Dockerfile target) that
    creates an application, plays a healthy, a flaky and an at first dead
    receiver, and sends made-up events. It changes only what the story needs: a
    `RETRY_SCHEDULE` of seconds, one day of retention and `ALLOW_PRIVATE_URLS`.
    The dashboard got an image (Next's standalone server), joined the `app`
    profile and can read its key from a file (`HOOKRELAY_API_KEY_FILE`). CI starts
    the demo and checks that a delivery arrives.
47. **Secrets are encrypted at rest** (#123,
    [ADR 0011](adr/0011-encrypt-secrets-at-rest.md)). The plan had them stored
    readable as a known limitation. A delivery whose secret can't be decrypted is
    held: nothing is sent and no attempt is used.
48. **Endpoints are managed from the dashboard** (#133): create, edit and delete,
    and show and rotate the signing secret. The dashboard only listed endpoints,
    disabled them and replayed. The forms have no rules of their own (the API's
    400 and 409 answers are what the person reads), and an edit sends only what
    was changed. The loading screen (`app/loading.tsx`) is gone: with it, a
    browser without JavaScript saw only "Loading…" on every page with data. A
    clicked link dims instead while its page is on the way
    (`components/PageLink.tsx`). The dashboard can also send a test event, retry
    a waiting delivery now and replay what an endpoint missed. That replay asks
    the API batch by batch for about 15 seconds in one request, then offers
    "Continue": no progress stream or background job, so it works without
    JavaScript and the dashboard stores nothing.
49. **`/docs` says what every route answers** (#134); the plan only asked for
    OpenAPI. Each response has a class that is the controller method's return
    type, so the compiler fails when a field is missing or has another type. It
    does not notice a field that is returned but not documented, so a test calls
    every route and compares the real answers with the document. The document is
    committed as `docs/openapi.json`: a diff shows that the API changed, and
    CI fails when the file is stale. It is written from the built app in Nest's
    preview mode, which needs no database or Redis.
50. **The dashboard has a dark theme** (#132, first part): it follows the system's
    setting. Every colour is a variable with two values, and a test reads the
    stylesheet and fails on a colour or a pair it doesn't check. Text boxes got an
    outline that reaches WCAG's 3:1, and the navigation is hidden while nobody is
    logged in.
51. **An overview of the deliveries** (#132): `GET /v1/stats` answers "is
    everything being delivered, and what needs me?". It is computed from
    `deliveries` when asked, not kept in a summary table, which would add a write
    to the delivery path or a job that has to be kept right. Postgres cancels any
    of its statements after 2 s (`503`). Test sends are left out: pressing "Send
    test event" must not make the overview say that something is wrong. Failures
    alone would show an outage hours late (a timeout or 5xx stays `PENDING` until
    the retries run out), so it also counts `retrying` deliveries and says since
    when one has waited for its first attempt. At most 3 are computed at once per
    API process (a bulkhead): without that, a handful of them took every
    database connection and ingestion answered `500`.
52. **The dashboard opens on that overview** (#132): `/` answers in words first,
    then gives the numbers and a chart. The chart is SVG drawn on the server, not
    a chart library: it needs no JavaScript, and its geometry is a pure function
    with tests. Its fills are colours of their own, checked for colour blindness,
    because the darker colours used for status text can't be told apart when
    filled. A refresh that gets no numbers keeps the ones on screen, with their
    time, and says why. On phones "Overview" leaves the top bar: the name leads
    there.
53. **A backlog goes last** (#149). The plan had one queue, first in, first out,
    so one application's 20,000 replayed events made everybody's new events wait
    about 10 s. Every job now has a BullMQ priority level: new work 1, a bulk
    replay 2, and one level down (10 at most) each time a job finds its endpoint
    full ([ADR 0015](adr/0015-a-backlog-goes-last.md)).

Changes made during Phase 8:

54. **A chaos test** (#157), which the plan didn't have: `npm run chaos` kills the
    service's processes, Postgres and Redis at random while events keep coming,
    and checks that no accepted event is lost. Tests check one crash point at a
    time, at a moment they choose; this kills at moments nobody chose
    ([CHAOS_TEST.md](CHAOS_TEST.md)). It takes minutes, so it isn't part of
    `npm test`.

55. **Hookrelay sends an event when it disables an endpoint** (#158,
    [ADR 0016](adr/0016-an-event-when-an-endpoint-is-disabled.md)): the plan
    disabled it and told nobody. `hookrelay.endpoint.disabled` goes only to
    endpoints that name it, so an empty `eventTypes` no longer means literally
    every type. It is written with the disabling (a transactional outbox).

56. **A compose file for a server** (#159): `docker-compose.prod.yml` puts Caddy
    in front, which gets the certificates and is the only service with published
    ports. Postgres and Redis have passwords, every secret is required,
    `ALLOW_PRIVATE_URLS` is fixed to `false` and every container's log has a
    limit. The steps are in [deploy.md](deploy.md), and CI starts the file and
    checks it through Caddy (`docker/check-prod.sh`). The plan stopped at a
    compose file for development.

57. **A dump of the database every day** (#160,
    [ADR 0017](adr/0017-a-dump-a-day.md)): the plan had no backups. The `backup`
    service keeps a week of dumps, and CI proves on every change that one can be
    restored (`docker/drill.sh`): what was waiting is delivered, and what was
    delivered before the backup is not sent again.

58. **An API key can be replaced with an overlap** (#161,
    [ADR 0006](adr/0006-api-key-hashing.md)). `rotate-key` takes an optional
    `keepOldKeyHours` (0 to 168). Without it the old key stops at once, as before.
    With it, the replaced key works too until `previousKeyExpiresAt`. Its hash is
    kept in a second column, and the guard reads that column only when no current
    key matches, so a normal request costs the same as before.
    `previousKeyLastUsedAt` says when the replaced key was last used: written at
    most once a minute, beside the request, and skipped when the row is locked,
    so it never makes a request wait.

## 9. Known limitations

The list for users is in [limitations.md](limitations.md).

- Secrets are encrypted with a key from the environment, not a KMS. That protects a
  copy of the database, not a compromised API or worker process, and not against
  someone who can write to the database (ADR 0011). Event payloads are not encrypted.
- The dashboard's login is one shared password (42): no user accounts or audit
  trail, a stolen session cookie works until it expires (12 h) or the password
  changes, and a flood of wrong passwords can keep the owner out while it lasts.
- Two replay requests for the same event at the same moment can both create a
  delivery (one extra, deduplicated by receivers via `webhook-id`). So can one
  that runs while the endpoint's missed events are being replayed: replaying one
  event doesn't take the endpoint lock.
- Ordering isn't guaranteed: retries mean event 2 can arrive before event 1. That's
  normal for webhook systems, and receivers should use the payload timestamp.
- Integers beyond 2^53 lose precision. The body is read with `JSON.parse`, which
  rounds them to the nearest number a JavaScript double can hold, before we store
  anything.
- An endpoint's throughput is capped at about `ENDPOINT_MAX_CONCURRENCY` divided by
  its response time (§5.9). The setting is global, and jobs waiting for a slot poll;
  those turned away most often are taken last.

*Closed since this list was first written:* DNS rebinding (#37, §5.3), the
missing per-application ingestion limit (#38, §5.1), the dashboard having no
login at all (#130) and secrets stored in plain text (#123).

## 10. Resolved questions and additions

Resolved with the proposed defaults: podman-compose for local containers, the admin
key for applications, replay semantics as in §4, 3xx = permanent, **full jitter**
(trade-off documented in an ADR), empty `eventTypes` = all events (one exception
since #158: deviation 55), and the default branch renamed to `main`.

Additions beyond the spec, each small and useful in an interview or demo:

| Phase | Addition | Why |
|---|---|---|
| 1 | `POST /v1/applications/:id/rotate-key` | Keys are shown once, so a lost or leaked key needs a way out |
| 2 | `scripts/demo-receiver.ts` | A tiny receiver that verifies signatures and prints events, for live demos |
| 3 | Endpoint secret rotation with a 24h overlap (we sign with **both** secrets during it) | Shows why the signature header allows several signatures: receivers can switch with no downtime |
| 3 | `GET /v1/endpoints/:id/deliveries?status=FAILED` | A dead-letter view per endpoint, which the dashboard also needs |
| 3 | SSRF guard: reject endpoint URLs that resolve to private/loopback/link-local IPs, checked again at send time; `ALLOW_PRIVATE_URLS=true` in dev/test | Without it, anyone with an API key can make our server call `169.254.169.254` (cloud metadata) or internal services |
| 4 | Retention job: delete events older than `EVENT_RETENTION_DAYS` (default 30) | Otherwise the tables grow forever |
| Hardening | Per-application ingestion limit: `429` + `Retry-After` over `INGEST_RATE_LIMIT_PER_SECOND` (default 100) | One application's retry loop can't use up the API's capacity for everyone else |
| Hardening | Per-endpoint concurrency limit: `ENDPOINT_MAX_CONCURRENCY` (default 5) | One application's hung receiver can't fill every worker slot and delay everyone else |
| Hardening | Worker liveness: a heartbeat file the worker touches every 10 s while its queue consumers run, and a `HEALTHCHECK` (Dockerfile and compose) that fails once the beat is 30 s old | A worker that is up but wedged (a blocked event loop, a consumer loop that ended) was invisible: the process was still running |

Secret rotation adds two nullable columns to `Endpoint` (`previousSecret`,
`previousSecretExpiresAt`) in Phase 3's migration.

Phase 7 added more (test events, replaying missed events, "retry now", statistics,
the dashboard's login and others): deviations 40 to 53 in §8 describe them.
