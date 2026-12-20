# Progress

## Done
- **Phase 0 — Plan** (approved 2026-12-07): see [`PLAN.md`](PLAN.md). Open questions
  resolved with the proposed defaults; additions listed in PLAN §10.
- **Phase 1 — Foundation** (2026-12-07)
  - NestJS 12 (ESM), TypeScript 6 strict, oxlint, Prettier, Jest 30 (ESM mode)
  - `docker-compose.yml`: Postgres 17 (dev + test databases), Redis 7 with AOF
  - Prisma 7 schema with all five tables, plus the initial migration
  - Env validation at boot (`src/config/env.validation.ts`)
  - `/health` (liveness) and `/health/ready` (Postgres + Redis, 2s timeout each)
  - Admin key guard and app API-key guard (SHA-256 hashed keys, constant-time
    admin compare)
  - Applications CRUD + key rotation (admin); endpoints CRUD + secret retrieval
    (app key), with tenant isolation (404 on other tenants' resources), cursor
    pagination, and enable/disable bookkeeping
  - 83 tests: 26 unit, 57 integration against real Postgres and Redis

- **Phase 2 — Event ingestion and delivery** (2026-12-07)
  - `POST /v1/events`: 202 Accepted; `Idempotency-Key` honoured for 24h (200 +
    `Idempotent-Replayed: true`); 256 KB body limit; race-safe through the unique
    constraint
  - Fan-out to enabled, subscribed endpoints in the same transaction as the event;
    jobs enqueued after commit; Redis outages don't lose events
  - `GET /v1/events` (filter + pagination), `GET /v1/events/:id` (per-endpoint
    delivery status), `GET /v1/events/:id/attempts`
  - Worker process (`src/worker.ts`): signed delivery, 10s timeout, no redirects,
    first 1 KB of the response stored; attempts recorded once even with duplicate
    or concurrent jobs
  - Standard Webhooks `sign()` / `verifyWebhook()` with replay protection,
    checked against the official library
  - Reconciler (every 30s) re-enqueues deliveries whose job was lost
  - `scripts/demo-receiver.ts`
  - 177 tests: 74 unit, 103 integration

- **Phase 3 — Reliability** (2026-12-07)
  - Retries on the configurable `RETRY_SCHEDULE` with full jitter; 5xx, 408, 429,
    timeouts and network errors retry, while other 4xx and 3xx dead-letter
    immediately
  - Dead-letter state (`FAILED`) after the last attempt; auto-disable after
    `ENDPOINT_DISABLE_THRESHOLD` dead-lettered deliveries in a row (reason
    recorded); a success resets the streak
  - Replay: `POST /v1/events/:id/replay` (endpoints whose latest delivery failed)
    and `POST /v1/events/:id/endpoints/:endpointId/replay` (one endpoint, also
    for backfilling)
  - Per-endpoint token bucket in Redis (atomic Lua, Redis clock); rate-limited
    jobs are delayed without using an attempt
  - Additions: secret rotation with a 24h dual-signing overlap,
    `GET /v1/endpoints/:id/deliveries?status=FAILED`, SSRF guard (on save and
    at send time)
  - Fix: `endpoints.event_types` had no default, so a NULL row silently matched
    no events (migration adds the default and backfills)
  - 261 tests: 124 unit, 137 integration (receiver down, slow, and every status
    class)

- **Phase 4 — Production readiness** (2026-12-07)
  - pino JSON logs: request ID on every line of a request (`X-Request-Id` reused
    or generated, echoed back); worker lines carry deliveryId/eventId/endpointId/
    attempt; headers never logged; pretty output in development
  - Graceful shutdown: workers finish in-flight jobs before Prisma disconnects
    (it now disconnects in the last phase); readiness answers 503 from the first
    shutdown phase. Verified with `docker stop` (exit 0)
  - `Dockerfile` with `api`, `worker` and `migrate` targets: non-root, no CLI
    tooling in the runtime images (332 MB, down from 564 MB); compose profile
    `app` runs the whole stack
  - GitHub Actions: format, lint, typecheck, build, tests with Postgres and Redis
    service containers, plus a Docker build job
  - OpenAPI at `/docs` (spec at `/docs-json`)
  - Fixes found along the way: `prisma generate` required DATABASE_URL, which
    broke installs in CI and Docker; the migrate image needed Prisma's engine
    baked in

- **Phase 5 — Dashboard and destinations** (2026-12-07)
  - TELEGRAM endpoint type (bot token + chat ID): events become readable
    `sendMessage` calls through the same pipeline (retries, dead-letter, replay,
    rate limiting, attempt log); defaults to 1 msg/s; the token is never returned
  - Next.js 16 dashboard (`dashboard/`): events with per-status delivery counts,
    event detail (payload, deliveries, attempt history, replay buttons),
    endpoints (enable/disable, failure streak, disabled reason), per-endpoint
    dead-letter view. The API key stays server-side (`server-only`)
  - `GET /v1/events` now includes `deliveryCounts` per status
  - Fixes: a TELEGRAM endpoint without a telegram config was accepted (a missing
    object passes `@ValidateNested`); connection errors to `localhost` showed an
    empty reason (AggregateError)
  - Checked in a real browser against live data (screenshots in the PR history)

- **Phase 6 — Load test and docs** (2026-12-07)
  - k6 load test (`loadtest/`), report in [`LOAD_TEST.md`](LOAD_TEST.md):
    sustained 400 events/s with API p95 111 ms, zero errors, end-to-end p95
    217 ms (4 API processes + 2 workers); one API process maxes at ~237 req/s
  - Found and fixed a hot-row lock (every successful delivery updated the same
    endpoint row): delivery with 2 workers went from 178/s to 387–520/s.
    Regression test added and shown to fail on the old code
  - Final README: architecture diagram, quick start, curl examples, guarantees,
    retry schedule, receiver verification (snippet tested), Telegram, dashboard,
    limitations
  - 7 ADRs in [`adr/`](adr/)

- **Test gaps (TDD pass)** (2026-12-08)
  - Bug fixed: with `ALLOW_PRIVATE_URLS=false`, a DNS failure at send time was
    recorded as a PERMANENT "Blocked" failure, so a short DNS outage dead-lettered
    deliveries and counted toward auto-disable. It is now RETRYABLE, as the
    spec says, and still never sent (fetch would resolve again). Test in
    `ssrf.e2e-spec.ts`, red before the fix
  - Reconciler: test that a tick stopping at `MAX_BATCHES_PER_TICK` is continued
    by the next one. Checked by breaking the resume logic: the test went red

- **Review fixes** (2026-12-08): issues #1–#4, each fixed in its own PR (#5–#8)
  - #1: a response body with a NUL byte couldn't be stored, so the attempt was
    never recorded and the webhook was sent again and again. NULs in stored
    response text are now replaced with U+FFFD
  - #2: the reconciler re-read the same oldest overdue rows every tick, so a
    backlog of deliveries whose jobs still existed hid the ones that had lost
    theirs. It now asks BullMQ whether the job exists and pages through the
    overdue rows (PLAN §5.5)
  - #3: a rate-limited backlog woke together and polled Postgres and Redis. A
    job with no token now reserves the next one (PLAN §5.6)
  - #4: Telegram truncation could cut an emoji in half, leaving a broken
    character at the end of the message. It cuts on a character boundary now

- **Hardening round 1** (2026-12-09): a full review filed issues #9–#15; one
  worker agent per issue (Orca), each test-first in its own worktree and PR;
  all merged, 340 tests passing on `main`
  - #9: a Redis outage made `POST /v1/events` hang ~4 min (BullMQ queues the
    command while reconnecting; the test mock rejected instantly, so it hid
    this). The enqueue now has a 1s deadline, and readiness answers 200
    `degraded` when only Redis is down (503 only for Postgres or shutdown)
  - #10: the retention job planned in PLAN §10 (`EVENT_RETENTION_DAYS`,
    default 30): hourly, batched deletes, skips events with a PENDING
    delivery, new index on `events.created_at`
  - #11: endpoint URLs with `user:pass@` are rejected (fetch refused them, so
    they retried for hours and leaked the password into logs)
  - #12: reusing an `Idempotency-Key` with a different body answers 422
    (request fingerprint), per the IETF draft and Stripe
  - #13: endpoint writes are scoped by `applicationId` themselves, not only
    by the read before them
  - #14: the "blocked URL = permanent" decision uses a flag, not the error
    text (a DNS error whose text began with "Blocked:" was dead-lettered)
  - #15: the SSRF guard checks the IPv4 inside NAT64 `64:ff9b::/96`
    addresses and blocks the local-use `64:ff9b:1::/48`

- **Hardening round 2** (2026-12-09): follow-ups to round 1's own fixes, issues
  #24–#27, #32 and #33, fixed in PRs #28–#31, #34 and #35
  - #24: a retention purge could delete a replay created at the same moment (the
    API had answered 202, and the delivery vanished), or make it fail with a 500.
    The purge now locks its batch with `FOR UPDATE`, and a replay whose event was
    purged first answers 404
  - #25: a long purge blocked the reconciler, because both ran on the
    `maintenance` queue, which runs one job at a time. The purge has its own
    `retention` queue
  - #26: during a Redis outage, the enqueues the API had given up on (#9) waited
    in memory and were sent as a burst when Redis came back. The API's BullMQ
    connection has no offline queue now
  - #27, #33: the SSRF guard blocks the other IPv6 forms that carry an IPv4
    address (IPv4-compatible, IPv4-translated, 6to4, Teredo) and the site-local
    range `fec0::/10`
  - #32: a purge batch that took longer than Prisma's default 5s transaction
    timeout was rolled back, and the next run picked the same rows, so purging
    could stall. Batches got explicit timeouts (since #36, below, they are only
    a backstop behind limits that Postgres enforces itself)

- **Hardening round 3** (2026-12-13 to 2026-12-18): issues #36–#38, #40–#47 and
  #55–#58, fixed in PRs #39, #48–#54, #59–#61 and #65. New ADRs: 0008, 0009,
  0010; ADR 0007 was updated
  - #36 (PR #39): the retention purge holds its locks briefly. Batches of 100
    events instead of 1000; `FOR UPDATE SKIP LOCKED`, so an event that is locked
    right now (a replay being inserted) is skipped until the next run, not waited
    for; and `lock_timeout` (1s) and `statement_timeout` (15s) set with
    `SET LOCAL`, so Postgres itself cancels a slow statement. Prisma's
    transaction timeout can't: it is a timer in our process and leaves the locks
    held. A batch that times out is retried at half the size
  - #37 (PR #49): DNS rebinding is closed. The worker sends through an undici
    `Agent` whose connection resolves the host name once, refuses private
    addresses, and connects to the addresses it checked. IP-literal URLs are
    checked just before sending. New dependency `undici`, so `engines` is Node
    >= 22.19.0 ([ADR 0009](adr/0009-ssrf-dns-pinning.md))
  - #38 (PR #48): a per-application ingestion rate limit, a Redis token bucket:
    `INGEST_RATE_LIMIT_PER_SECOND` (default 100, 0 = off), and `429` with
    `Retry-After` over it. It fails open: a Redis error, or no answer within
    100 ms, lets the event in. The API's Redis client no longer queues commands
    while Redis is down ([ADR 0010](adr/0010-ingest-rate-limit-fail-open.md))
  - #40 (PR #51): the reconcile and cleanup schedulers come back after Redis
    loses its data. Each worker checks every 60s and re-creates a missing one
    (`JobSchedulerKeeper`)
  - #41, #42 (PR #54): payloads are kept exactly as sent (`@EventBody()`, outside
    the global ValidationPipe, which dropped keys like `constructor`). What
    Postgres can't store is refused with a 400 that says where: nesting deeper
    than 64, NUL, unpaired surrogates, `__proto__` keys, numbers out of range. A
    path ID that can't be ours answers 404, and a Postgres data exception
    (SQLSTATE class 22) answers 400, not 500. Known limit: integers beyond 2^53
    lose precision, because `JSON.parse` rounds them
  - #43 (PR #50): deleting an endpoint while events are ingested or replayed no
    longer answers 500. The transaction runs once more, instead of locking the
    endpoint rows with `FOR SHARE`
  - #44 (PR #59): a per-endpoint concurrency limit, `ENDPOINT_MAX_CONCURRENCY`
    (default 5), as leases in Redis. A job whose endpoint is full is put back
    without using an attempt. In the test (5 worker slots, a 2s timeout, 12
    events for a hung receiver), an event for another application waited 3,955 ms
    before and about 40 ms after
    ([ADR 0008](adr/0008-endpoint-concurrency-leases.md))
  - #45, #46 (PR #52): the cursor is an opaque keyset position `(createdAt, id)`,
    not a row id. A cursor whose row was deleted no longer ends the list early,
    another application's id is no longer accepted as a position, and a malformed
    cursor is a 400. The dashboard's Endpoints page pages through all endpoints
    (it stopped at 100) ([ADR 0007](adr/0007-cursor-pagination.md))
  - #47 (PR #53): an `ADMIN_API_KEY` that starts with `change-me` is refused at
    startup, and a warning is logged when `ALLOW_PRIVATE_URLS=true` runs with
    `NODE_ENV=production`
  - #55, #58 (PR #61): an application deleted while its event is ingested
    answers 401 like an unknown key (it was a 500), and a replay no longer lists
    a just-deleted endpoint as disabled
  - #56 (PR #60): the dashboard's event page looks up exactly the endpoints its
    deliveries point at, by id (it only knew the first 100)
  - #57 (PR #65): indexes for the list filters (events by type, deliveries by
    status, applications by age), measured before and after:
    [`perf/list-filter-indexes.md`](perf/list-filter-indexes.md)

- **Follow-ups** (2026-12-20): issues #63 and #64, fixed in PRs #68 and #67
  - #63 (PR #68): `docker-compose.yml` passes every setting in `.env.example` to
    the app containers through `app-env`, with the defaults of
    `env.validation.ts`. It had skipped `WORKER_CONCURRENCY`,
    `DELIVERY_TIMEOUT_MS`, `RETRY_SCHEDULE`, `ENDPOINT_DISABLE_THRESHOLD` and
    `EVENT_RETENTION_DAYS`. Left out on purpose: `NODE_ENV` (the Dockerfile sets
    it) and `PORT` (the mapping is fixed at 3000).
    `src/config/compose-env.spec.ts` fails when the two lists drift apart or a
    compose default differs from the app's
  - #64 (PR #67): the ingest rate limit and events specs use the shared
    `configWith` helper instead of their own copies

## Status
**All six phases are done, and so are the hardening rounds above.** Nothing is
in progress.

Open follow-ups, filed and not started:
- #62: size the worker's Postgres pool for `WORKER_CONCURRENCY` (measure first)

Possible next steps, none started: encrypt secrets at rest, a dashboard login.

## Concepts to be able to explain

**Phase 3**
1. **Full jitter.** After an outage, every failed delivery would retry at the
   same moment and knock the receiver over again (the thundering herd). Taking a
   random delay between 0 and the scheduled one spreads them out. The price: the
   average wait halves (~8.7h instead of 17.5h across 7 attempts).
2. **Which failures to retry.** Retry when trying again could work: 5xx (broken
   for now), 408/429 (overloaded), and no response at all. Don't retry 4xx: the
   receiver understood the request and refused it, so the same request will get
   the same answer. A redirect is permanent too: we never follow redirects,
   because one could bounce us to an address the SSRF guard never checked.
3. **Token bucket in Lua.** Holds up to `rate` tokens and refills continuously.
   It runs as one Lua script, so the read-modify-write is atomic across workers,
   and it uses Redis's clock, so workers whose clocks disagree still share one
   timeline. Waiting for a token isn't an attempt: the job goes back into the
   queue. A job with no token *reserves* the next one (the bucket goes
   negative), so a backlog wakes up once per job, in line, instead of all
   retrying together (#3).
4. **Replay creates new deliveries.** It never resets old ones: history is
   immutable, and each replay gets a fresh retry schedule.

**Phase 4**
1. **Why shutdown order matters.** SIGTERM -> stop taking work -> finish what's
   in flight -> close connections. If the database closed first, a job finishing
   during shutdown couldn't record its attempt. It would then be sent again on
   restart (still at-least-once, but avoidable).
2. **Liveness vs readiness.** Liveness asks "should I be restarted?"; readiness
   asks "should I get traffic?". During shutdown, or when Postgres is down,
   readiness fails while liveness passes: restarting wouldn't help.
3. **Correlation IDs.** One ID per request, on every log line, echoed to the
   caller, and accepted from upstream. "Why did request X fail?" becomes a single
   log search.

**Phase 5**
1. **Keep secrets on the server.** The dashboard calls the API from server
   components and Server Actions, so the API key never reaches the browser. A
   leaked key in client JS is a classic mistake; `import 'server-only'` turns it
   into a build error.
2. **Adding a destination without new reliability code.** Telegram is just a
   different request builder. Classification (429 retry, 400/401/403 permanent),
   retries, dead-letter and replay are shared, because delivery state lives in
   one place.
3. **`jsonb` doesn't preserve key order.** Postgres normalises object keys, so
   the payload comes back as `{amount, orderId}` even if it was sent as
   `{orderId, amount}`. Semantically equal, but receivers (and tests) must not
   depend on key order. Signatures are fine, because we sign the exact bytes we
   send.

**Phase 6**
1. **Open vs closed load models.** Closed (N users back-to-back) finds the
   maximum, but hides latency, because users wait. Open (fixed arrival rate)
   matches real traffic, which keeps coming when you slow down. Report p95 from
   an open run at a sustainable rate.
2. **Measure, then fix.** CPU per process showed the API was CPU-bound (scale
   out), not the database. `pg_stat_activity` showed workers waiting on one row
   lock, so the fix was a conditional UPDATE, not more workers. More workers
   made it *worse*, which is the tell-tale sign of contention.
3. **Hot rows.** Any row that every request updates (counters, "last seen",
   streaks) serialises all of them. Avoid unconditional writes on shared rows;
   write only when the value changes, or move counters out of the hot path.

**Hardening round 3**
1. **`SKIP LOCKED`, and timeouts the database enforces.** The retention purge is
   background work, so it must never queue behind foreground work.
   `FOR UPDATE SKIP LOCKED` locks the batch's rows and *skips* rows someone else
   holds (a replay being inserted). That event is simply purged on the next
   hourly run. A timeout that lives in the client (Prisma's transaction timeout)
   is only a timer in our process: when it fires, the statement keeps running
   inside Postgres and keeps its locks. `SET LOCAL lock_timeout` and
   `statement_timeout` are enforced by Postgres, which cancels the statement and
   frees the locks itself. `SET LOCAL` ends with the transaction, so it can't
   leak to the next user of a pooled connection.
2. **DNS rebinding is a TOCTOU bug.** Time of check, time of use. The guard
   looked the name up and checked the address, and then `fetch` looked it up
   again to connect. A hostile DNS server answers "public" the first time and
   `127.0.0.1` the second time. A better check can't fix this, because the gap
   is the bug. The fix removes the gap: resolve once, inside the connection (the
   `lookup` of an undici `Agent`), check every address, and connect to exactly
   those addresses. The check when an endpoint is saved is now only friendly
   advice.
3. **Fail open or fail closed.** When the limiter can't get an answer (Redis is
   down), does the request pass? The ingestion limit fails open: it protects
   capacity and not correctness, and ingestion is built to work without Redis
   (ADR 0001). Failing closed would turn a Redis outage into an ingestion
   outage, and producers retry, which adds load. The delivery token bucket fails
   the other way (the job fails and BullMQ retries it), because a job can wait
   and an HTTP request can't. Failing open needs a deadline (100 ms) and a quiet
   log (one warning per 10 s), or a slow Redis would slow every request and
   flood the log.
4. **Keyset vs offset pagination, and opaque cursors.** `OFFSET n` reads and
   throws away n rows, and shifts when rows are added. Keyset pagination
   remembers where the last page ended, `(createdAt, id)`, and asks for the rows
   after that position, so page 1,000 costs the same as page 1. A cursor that is
   a row id has to find that row again, and fails if it was deleted; a position
   doesn't. The cursor is opaque (base64url) so we can change its format, and
   strictly validated: a malformed one is a 400, not a guess. The
   `createdAt <= cursor` line looks redundant, but it lets Postgres start the
   index scan at the cursor instead of at the newest row.
5. **Reject, don't sanitize; 4xx or 5xx for a producer that retries.** A
   producer retries a 5xx, because it says "our fault, try again". Input
   Postgres can't store (a NUL, a lone surrogate) answered 500, so a producer
   sent the same event for ever. A 4xx says "your request is wrong, don't repeat
   it". Cleaning the input up is worse: dropping a key or replacing a character
   delivers, and signs, something the producer never sent. So we refuse it with
   a 400 that says where. The same reason keeps the payload out of the global
   ValidationPipe, which rewrote it.
6. **Retry once on a foreign-key race, instead of `FOR SHARE`.** Reading the
   endpoints and inserting their deliveries are two steps, and an endpoint can be
   deleted in between: the insert fails on the foreign key. `FOR SHARE` would
   prevent that by locking every endpoint row on every event, which brings back
   the hot row from the load test, to guard against a rare race. Running the
   transaction once more costs nothing unless the race happens, and the second
   read no longer has the deleted endpoint. Don't make every request pay for
   something that rarely happens. Only once: a second failure would need another
   delete at the same instant.
7. **Leases vs counters, and head-of-line blocking.** One hung receiver at the
   front of a shared queue holds worker slots until its timeout, and everything
   behind it waits (head-of-line blocking). A bulkhead limits how much of a
   shared resource one party can use, like the compartments of a ship: here, at
   most `ENDPOINT_MAX_CONCURRENCY` slots per endpoint. A counter (`INCR` /
   `DECR`) breaks when a worker crashes between the two: the count never goes
   down, and the endpoint loses a slot for good. A lease has an expiry time, like
   a lock with a TTL, so a crash costs the slot only until it runs out. The lease
   has to outlast the send (timeout + 5s), or the slot would go to someone else
   while it is still in use.

## Open questions
- None blocking. See "Notes for review" below.

## Notes for review
- `npm audit` reports 3 high-severity advisories in production dependencies. All
  three come from one ReDoS in `effect`, which Prisma uses only to parse
  `prisma.config.ts`, so user input never reaches it. The other advisories are in
  dev tooling (`minimatch` under Nest CLI and Jest). We'll pick up fixes as Prisma
  and Nest release them.

## Environment notes
- GitHub: https://github.com/Ziyadin23/Hookrelay (public).
- Local containers run on Podman via `podman-compose` (installed with
  `uv tool install podman-compose`). `docker compose` works with the same file.
