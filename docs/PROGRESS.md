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

- **Hardening round 4** (2026-12-20 to 2026-12-22): a review of the dashboard and
  another of the backend, plus the two follow-ups before them. Issues #62–#64,
  #69–#73, #75–#77, #82–#92 and #95, fixed in PRs #67, #68, #78–#81, #93, #94,
  #96–#99, #101, #103, #105, #107–#114, one worker agent per issue as before. All
  merged; 1,021 tests in 55 suites passing on `main` (CI, `591c1fb`). With #92 the
  round closed every issue the two reviews filed, except #74, which waited for a
  decision (done since, below). ADRs 0003, 0005, 0008 and 0010 were updated
  - **Follow-ups**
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
  - **Dashboard review** (`dashboard/`, its own package; 95 unit tests)
    - #69 (PR #79): every id the dashboard puts into an API path goes through
      `segment()` in `lib/api.ts`: the API's own rule (1 to 64 letters, digits,
      `_`, `-`), then `encodeURIComponent`. A Server Action is a public POST
      endpoint and `action.bind(null, id)` doesn't hide the id, so it takes
      whatever a browser posts; an id that can't be ours is not-found and no
      request is made
    - #73 (PR #80): a bad event type or a hand-edited cursor no longer shows the
      error page. The list says "Invalid event type" (the box keeps what was
      typed) or "Invalid filter or cursor" with a link back; only a 400 is caught
      (`orBadRequest`), and the first value of a repeated parameter is used
    - #76 (PR #78): `AutoRefresh` polls only while the tab is visible and a pending
      delivery is due within 60 s (`shouldPoll`, a pure function), not for the
      whole 10 h of a long backoff
    - #72 (PR #81): every API call from the dashboard times out after 10 s
      (`AbortSignal.timeout`, which also covers reading the body) with its own
      "timed out" message
    - #71 (PR #108): Next.js hides the message of an error thrown from a Server
      Component in production, so "Can't reach the API" and "Invalid API key" only
      showed under `next dev` (checked with `next start`: HTTP 500 and a digest).
      `withApiProblem` renders an `ApiError` as a panel (the cause and what to
      check, never the key); "Try again" is `router.refresh()` in a transition,
      then `reset()`, which alone never re-ran the server render
    - #70 (PR #109): a replay button is offered only where the API will accept it
      (`lib/replay.ts`: the latest delivery of an endpoint, never PENDING, an
      endpoint that exists and is enabled), with the reason as text. The replay
      and enable actions return their result (`useActionState`: "Replay queued",
      "2 endpoints skipped: disabled", or the API's refusal) instead of throwing.
      Checked in a real browser: a stale click showed the error page before and a
      message after. The endpoint page only knows the rows it shows, so a newer
      delivery on another page is caught by the API's 409, shown as a message
    - #75 (PR #110): `loading.tsx`; a labelled exact-match filter; hidden "Actions"
      headers; named navs and `aria-current` tabs; every table in a focusable
      scroll region (the old tables silently clipped columns on a phone); times in
      UTC, shown; `--muted` nudged from 4.49:1 to 4.68:1, with a test that reads
      the real CSS. Disable stays without a confirmation: Enable undoes it
    - #77 (PR #111): the dashboard README has the production commands and the
      "no login, keep it private" warning; the root README no longer says the
      compose `app` profile runs "everything" (the dashboard isn't in it)
  - **Backend review**
    - #82 (PR #93): when Postgres refused the record of an attempt after the
      request had gone out, the job failed, BullMQ ran it again (a run starts by
      sending), and then the reconciler re-added it: the webhook was sent over and
      over, with nothing in the log. The job now waits in Redis (5 s, doubling to
      10 min, jittered) with no BullMQ attempt, and BullMQ worker errors, failures
      and stalls are logged (`LoggingWorkerHost`). Deleting the delivery meanwhile
      is `not-found`, not a retry. ADR 0005
    - #83 (PR #96): deleting an endpoint or application could answer 500: the
      cascade locks the endpoint row and then its delivery rows, `record()` the
      other way round, and Postgres aborts one side of the deadlock. The delete
      now removes the deliveries first and the endpoint (or application) after,
      in one transaction: `record()`'s order. With a real worker recording 40
      failing deliveries (40 trials): `main` answered 500 for 34 and Postgres
      counted 60 deadlocks; now every delete answers 204 and there are none.
      `isDeadlock` (SQLSTATE `40P01`) and a 503 with `Retry-After` in
      `PrismaExceptionFilter` stay as a safety net
    - #84 (PR #98): rotating a secret is one `UPDATE ... RETURNING`, so two
      rotations at once serialize and every returned secret is stored. A second
      rotation inside the 24 h overlap is allowed and ends the first overlap (only
      one old secret is kept), so a leaked secret can be killed at once
    - #85 (PR #99): `MAX_ENDPOINTS_PER_APPLICATION` (default 1,000). An event
      fans out to all endpoints in one transaction: 0.4 s at 1,000, a 500 and
      nothing stored at 25,000. Creating one more answers 409; an application
      already over the limit keeps what it has. The create locks the application
      row with `FOR NO KEY UPDATE`, so concurrent creates at the limit admit one
    - #86 (PR #101): URLs that `@IsUrl` accepts but `new URL()`/fetch can't use
      (`foo.0x1`, an IPv6 zone id, a zero width joiner) or that fetch refuses by
      port (25, 587, 2049, 5060, 6000, ...) answer 400 at save time under both
      `ALLOW_PRIVATE_URLS` settings. A stored one is `invalidUrl` and PERMANENT
      (one attempt, then FAILED, from a flag, not the text). U+00AD parses fine,
      so it stays accepted
    - #87 (PR #107): Postgres and Redis are published on `127.0.0.1` only; the
      API's port stays open (it has its own auth). `api` and `worker` restart
      unless stopped; the one-shot `migrate` doesn't
    - #88 (PR #94): the delivery token bucket clamps elapsed time to 0 (as the
      ingest one did). A backward step of Redis's clock used to put an endpoint's
      bucket in debt: a 3,600,199 ms wait where 200 ms is right
    - #95 (PR #97, found while fixing #88): the ingest bucket kept refusing after
      a backward step, because a refusal writes nothing and the stamp stayed in
      the future. A refusal now sets a future stamp back to now, and nothing else
    - #89 (PR #105): `168.63.129.16` (Azure's WireServer) is blocked, its IPv6
      forms too. The "private or reserved address" message no longer says which
      address (the 400, the stored attempt, `lastError`): a tenant could map the
      operator's internal names. The address is in the server log, with the ids
    - #90 (PR #103): a rate-limit reservation now holds only under the rate it was
      made at, so lowering a limit applies to a waiting backlog at once (before,
      it kept the old rate: all 40 in 3.1 s at a new 1/s). Raising or removing a
      limit still reaches a waiting backlog only as its slots come, now
      documented (README, PLAN 5.6, ADR 0008). A first version woke every waiting
      job on a timer; it was dropped for its cost (#104)
    - #91 (PR #112): a test (no production change) that every retry carries a
      later `webhook-timestamp` with a signature over it and the same
      `webhook-id`
    - #62 (PR #113): measured first (`perf/db-pool.md`): at `WORKER_CONCURRENCY=50`
      the 10-connection pool queued 40 jobs and held the worker to 301–343
      deliveries/s against 489–526/s on 50 connections, and no pool size down to 3
      produced a transaction error. `DATABASE_POOL_SIZE` (0 = automatic: 10 for the
      API, `WORKER_CONCURRENCY` with a floor of 10 for the worker), and the
      `max_connections` budget in the README. The original 1,603 failed requests
      did not reproduce and stay unexplained
    - #92 (PR #114): two operations items. The CI workflow's token is read-only
      (`permissions: contents: read`; no step needs more, and the three job names
      that branch protection requires are unchanged). The worker, which has no
      port, gets a liveness check: a timer in the worker process touches a
      heartbeat file every 10 s, but only while all three BullMQ consumers
      (deliveries, maintenance, retention) are still running, and a `HEALTHCHECK`
      fails once the file is 30 s old (three missed beats). It is stated in the
      `Dockerfile` and again in `docker-compose.yml`, because podman builds OCI
      images, which drop `HEALTHCHECK` (the compose entry works whatever the image
      format). Checked on the real image by freezing the worker with `SIGSTOP`:
      `healthy`, then `unhealthy` after 45 s, then `healthy` again after
      `SIGCONT`. It makes a wedged worker visible; nothing restarts it
  - **Tooling** (PR #102): `format` and `format:check` cover the same files as
    CI; `npm run check` runs what CI's main job runs, `npm run check:dashboard`
    the dashboard job; a Claude Code hook formats each file Claude's Edit and
    Write tools change

- **Round 4 follow-ups** (2026-12-23): issues #74, #116 and #117, plus two tooling
  PRs. #104 was closed as not planned. All merged; 1,038 tests in 57 suites passing on
  `main` (CI, `2592d81`)
  - #74 (PR #120): replayed history is labelled, not hidden. The counts and the
    `status=FAILED` filter still cover every delivery row (the events list now says
    "including replays"), and a failed row with a later delivery is tagged
    "replayed". The dead-letter tab filters the successful replay out, so the
    dashboard couldn't know: `GET /v1/endpoints/:id/deliveries` has a new field,
    `hasNewerDelivery`, from one extra query per page (4.5 ms for a page of 100 with
    525,000 deliveries; no new index). Replay is no longer offered on a row whose
    newer delivery is hidden by the filter or on another page
  - #116 (PR #118): the API container has a health check under `podman compose`,
    stated in the compose file as the worker's is. It asks `/health`, so an outage of
    Postgres or Redis doesn't mark the API unhealthy. Checked on real containers:
    `healthy` with both stopped, `unhealthy` 34 s after a `SIGSTOP`. A test
    compares both services' checks with the Dockerfile's
  - #117 (PR #119): the Docker job's `type=gha` cache flags are gone. They never
    cached anything: GitHub gives the cache token to actions, not to `run:` steps,
    and buildx drops the flags silently. A working cache wouldn't finish CI
    sooner, because the test shards take longer than the Docker job
  - PR #100: CI runs the tests in four shards, each with its own Postgres and Redis.
    A small job keeps the check name that branch protection requires, and fails
    unless every shard and the static checks passed
  - PR #106: `npm run setup:worktree` gives a git worktree its own test database,
    Redis db and fake-Telegram port (`.env.test`), so test runs in two worktrees
    don't wipe each other's data

- **Phase 7 — Running it day to day** (2026-12-25 to 2026-12-26): what somebody who
  runs the service needs after the first day. All merged; 1,408 tests in 76 suites
  passing on `main` (CI, `482189e`), and the dashboard's 310 unit and 22 end-to-end
  tests. The last number in each pair of brackets is the change in
  [`PLAN.md`](PLAN.md) §8
  - #126 (PR #136, 40): `POST /v1/endpoints/:id/test` sends a test event to one
    endpoint. It is signed, retried and logged like any other delivery, but the
    statistics and "replay missed events" leave it out
  - #125 (PR #138, ADR 0012, 41): worse than the issue said. libuv runs only two
    name lookups at a time, so two sends to a name server that never answers stalled
    every other lookup. With the SSRF guard on, host names are now resolved with
    c-ares, off that thread pool, and a lookup gives up after 5 s
  - #130 (PR #139, ADR 0014, 42): the dashboard asks for a password and keeps the
    session in a signed cookie. The check is in `lib/api.ts`, in front of every call
    to the API, not in Next's middleware, which one request header could once skip
    (CVE-2025-29927)
  - #127 (PR #140, ADR 0013, 43): `POST /v1/endpoints/:id/replay` sends again what
    an endpoint missed. That includes events sent while it was disabled: they had no
    delivery at all, so replaying them one by one sent nothing
  - #129 (PR #141, 44): a retry waits what the receiver asked for (`Retry-After`, at
    most 24 h) plus our own random delay. `410 Gone` disables the endpoint, but only
    while it still has the URL that answered
  - #128 (PR #143, 45): "retry now" brings the waiting attempt forward and adds no
    attempt. It changes Redis first and Postgres second: the other way round, a
    Redis failure would leave a row that says "due now" and a job that still sleeps
  - #131 (PR #142, 46): `docker compose -f docker-compose.demo.yml up --build` starts
    everything with made-up traffic. CI starts it too and waits for a delivery, so a
    broken demo fails the build
  - #123 (PR #137, ADR 0011, 47): signing secrets and Telegram bot tokens are
    encrypted at rest. A lost key loses them, and the old processes must be stopped
    before the new ones start: an old worker signs with the encrypted text and does
    not notice
  - #133 (PR #144 and #150, 48): endpoints are managed from the dashboard (create,
    edit, delete, signing secret, test event, retry now, replay missed). Trying the
    forms without JavaScript showed that `loading.tsx` left every page with data
    stuck at "Loading…". The file is gone
  - #134 (PR #146, 49): `/docs` says what every route returns, and
    `docs/openapi.json` is committed. The compiler notices a missing field but not an
    extra one, so a test compares real answers with the document
  - #132 (PR #147, #148 and #151, 50 to 52): a dark theme, `GET /v1/stats` and an
    overview page. The statistics are computed when asked, at most 3 at once per API
    process: with 20 requests at once and no limit, other applications' events
    failed with 500
  - #149 (PR #152, ADR 0015, 53), found by our own bug hunt: one application's
    backlog made everybody's new events wait (8.8 to 12.7 s behind 20,000 replayed
    events; 13 to 71 ms after the fix). Jobs now have priority levels. The hunt's
    other finding, that a replay right after enabling an endpoint can miss an event,
    is written down in ADR 0013
  - #135 (PR #153): the README is the overview now, and the details are in pages in
    `docs/`. Writing it turned up nine sentences of the old one that were not true
  - #121 (PR #124), left open by the round before: no dashboard page scrolls
    sideways on a phone
  - PR #145: fixed a flaky DNS test (a timer can fire just under 1 ms early by
    `performance.now()`), and CI no longer builds each image twice

- **Phase 8 — Ready for a real server** (2026-12-27 to 2026-12-28): what was missing
  before anybody else's events should depend on it. All merged except the last part of
  #162, which waits for a decision; 1,563 tests in 85 suites passing on `main` (CI,
  `3d103bd`), and 335 in the dashboard. The numbers in brackets are as in Phase 7
  - #157 (PR #173 and #175, 54): `npm run chaos` kills the API, the workers, Postgres
    and Redis at random while events keep coming. In 8 runs of 6,000 events, no
    accepted event was lost; 18 to 47 arrived twice, which at-least-once allows. With
    the reconciler switched off, the same run lost 402, so the check can fail. GitHub
    runs it every Monday ([CHAOS_TEST.md](CHAOS_TEST.md))
  - #158 (PR #163, #172 and #174, ADR 0016, 55): when Hookrelay disables an endpoint, it
    stores an event, `hookrelay.endpoint.disabled`, for the endpoints that ask for this
    type. A Telegram chat gets it as a sentence. Building it showed a risk that is
    closed now: the transaction that records an attempt also disables the endpoint, so
    an error in the second part would have undone the record of a request that was
    already sent
  - #159 (PR #169 and #177, 56): `docker-compose.prod.yml` runs everything on one
    server, behind Caddy, which gets the certificates. Nothing else can be reached from
    outside. [deploy.md](deploy.md) leads from an empty server to the first delivery,
    and CI starts the file and checks it from outside
  - #160 (PR #176, ADR 0017, 57): a compressed dump of the database every day, kept for
    a week, and a command that restores one. CI proves the restore on every change: it
    deletes the database of a second copy of the setup, restores it, and looks at what
    gets delivered. An event accepted after the last dump is lost, and the guide says so
  - #161 (PR #164 and #165, ADR 0006, 58): the old API key can keep working for up to a
    week after a rotation, and the API says when it was last used, so that nobody has
    to guess when it is safe to let it go
  - #162 (PR #167, #168 and #170): CodeQL reads the code on every change (87 rules, no
    finding), the CI's actions are pinned to a commit, and two packages that the Prisma
    CLI brings along are lifted to versions without known holes: `npm audit
    --omit=dev` went from 4 to 0. Still open: a security policy (PR #166) and updates
    proposed by Dependabot once a month (PR #171). Both are ready, but need settings of
    the GitHub repository that only its owner decides on
  - PR #177: CI failed in 2 of 12 runs because port 443 was taken. It wasn't our bug:
    some of GitHub's machines run a proxy of their own on that port. CI uses other
    ports now
  - **Bug hunt over the whole phase**, by agents that had not written any of it. Each
    finding was reproduced before it counted, and each fix in the code has a test that
    failed first
    - #178 (PR #182, ADR 0006): a leaked key could hold off its own replacement. A
      rotation waited behind the events that were being accepted, so with a steady
      stream of them the old key went on working: 22.6 s in a test, until the events
      stopped, and 0.8 s now. Older than this phase. Deleting an application had the
      same problem
    - #179 (PR #181, ADR 0013): after a repair, "replay missed events" told an endpoint
      that it had just been disabled
    - #180 (PR #183, ADR 0016): when storing the event about a disabled endpoint took
      more than 5 s, the attempt was not recorded and the webhook went out again and
      again
    - #185 (PR #189 and #190): an application with more than about 100,000 events could
      not be deleted any more, nor an endpoint with 200,000 deliveries: the delete was
      one transaction, and Prisma ends one after 5 s. The history now goes in small
      batches and the row itself last, so a million events take about a minute
    - #188 (PR #191, ADR 0017): a restore that was interrupted could not be repeated,
      and one that was cut off at the wrong moment left an empty service that looked
      healthy. The old and the new database now swap names in one step, and the drill
      proves it
    - Smaller ones (PR #184, #186, #187, #192, #193, #194): the form for an endpoint
      could be read so that all other events stopped, two backups at the same time got in
      each other's way, `docker/drill.sh` failed with Podman, two tests failed now and
      then on a busy machine, and a dozen sentences in the documents and the dashboard
      were not true
    - What held: the server guide from the first step to the last, every way of changing
      a password or a key, an update and the way back, 203 links, and three full test
      runs on two versions of Node. Taking out the fixes for #178 to #180 one by one made
      exactly the intended test fail each time

## Status
**All eight phases are done, and so are the hardening rounds and their
follow-ups.** One decision is open, see "Open questions".

Neither Phase 7 nor Phase 8 made an event more expensive. Three versions were measured
in turns, four runs each, on mains power: 10.4 ms of CPU per event before Phase 7,
10.3 ms after it, and 10.3 ms after Phase 8
([LOAD_TEST.md](LOAD_TEST.md#before-and-after-phase-8)).

Decided against: #104, waking an endpoint's waiting backlog when its rate limit
changes. Nothing is wrong without it, a raised limit is only slower to take effect,
and that is documented. The issue keeps the event-driven design.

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

**Hardening round 4**
1. **A retry is only safe before a side effect, and two retry clocks multiply
   (#82).** Sending a webhook and recording that we sent it can't be one
   transaction: the HTTP request can't be rolled back. If the job fails before the
   send, running it again repeats a read. If it fails after, running it again
   sends again, and BullMQ's retry can't tell the two apart. Worse, there were two
   clocks: BullMQ retried the job 5 times, and when it gave up, the reconciler
   (which re-adds any overdue delivery without a job) started the five again, so
   one refused write became an endless send loop. The fix doesn't retry: after
   the send the job *waits* (5 s, doubling to 10 min, jittered, with no BullMQ
   attempt), so the reconciler sees a job and leaves it alone, and Postgres stays
   the only record. It still allows a duplicate send, paced: that is at-least-once.
2. **One lock order beats a retry (#83).** A deadlock needs two transactions that
   take the same two locks in opposite orders: A holds X and wants Y while B holds
   Y and wants X, and Postgres aborts one after a second. `record()` locks the
   delivery row and then the endpoint row; deleting an endpoint locked the
   endpoint row and then, in the foreign-key cascade, its deliveries. The first
   fix was the usual one, retry the aborted delete once. Measured with a real
   worker it still failed 9 to 11 deletes in 40 (two runs), because workers keep
   arriving while the delete waits. Taking the locks in the worker's order (delete the
   deliveries first, in the same transaction) removed the deadlock: 0 in 40.
   Retry is the fallback for when you can't control the order, and here the
   cascade picked its own order until we spelled it out. The 503 with
   `Retry-After` is what's left for what slips through.
3. **Read-modify-write in one statement (#84).** Reading a secret, then writing
   `previous = <what I read>`, lets two requests start from the same value: the
   later write erases the earlier, and one caller is handed a secret that was
   never stored (a lost update). `UPDATE ... SET previous = secret, secret = $new
   RETURNING ...` reads and writes under the row lock, and the second statement
   sees the first one's result. The alternatives (`SELECT ... FOR UPDATE` in a
   transaction, or a version check with a retry) are longer for the same result.
   The rule for a second rotation inside the overlap was a product decision: allow
   it, because the emergency is a leaked secret, and a 409 would leave it valid
   for a day.
4. **An exact cap without a hot row (#85).** "Count, then insert" lets two creates
   at the limit minus one both count the same number and both insert. Locking the
   application row first makes them queue. The mode matters: events take `FOR KEY
   SHARE` on that row (the foreign key of their insert), and `FOR NO KEY UPDATE`
   doesn't conflict with it, so creating an endpoint serialises creates and never
   slows ingestion. `FOR UPDATE` would have blocked every event for the length of
   a create. Check on the way in, never on the way out: an application already
   over the limit keeps what it has.
5. **Polling costs by the backlog, sleeping costs nothing, events give both
   (#90, #104).** A delivery that finds no rate-limit token reserves the next
   slot and sleeps until it. Nobody tells it if the limit changes meanwhile. The
   obvious fix, every waiting job looks again every N seconds, costs in proportion
   to the backlog for as long as it lasts: a Telegram endpoint at 1 message/s fed
   100 events/s builds about 360,000 waiting jobs an hour, which at a 30 s recheck
   is 12,000 wake-ups a second. So the reservation now records the rate it was made
   at (lowering a limit applies at once) and a raise is documented as slow. Being
   *told* when something changes (a PATCH enqueues one job that promotes the
   endpoint's waiting jobs) would cost once per change: that is #104.
6. **Errors that cross the server/client boundary are redacted (#71, #70).** In
   production, Next.js replaces the message of an error thrown from a Server
   Component or Server Action with a generic text and a digest, since it can't
   know the message has no secrets. "The API is down" and "wrong key" are the
   product's own behaviour, not secrets, so they are treated as data: the page
   catches the expected error where it happens and renders it, and an action
   *returns* `{ ok, message }` for what the API refuses (a 409, a 404) instead of
   throwing. What still throws is a bug, and shows a digest. The button is also
   only offered when the rules say it can work (the latest delivery, not pending,
   an enabled endpoint), with the API's refusal as the safety net for what the
   page can't know.
7. **Measure first, and a pool is a queue with a size (#62).** The worker held 50
   jobs on 10 database connections, and the suspicion was errors. A load test with
   the pool's own wait count and `pg_stat_activity` said otherwise: no errors at
   any pool size (the queue of 40 waits milliseconds, far below Prisma's 2 s
   `maxWait`), but the pool capped throughput: 209/s on 3 connections, 301–343/s
   on 10, 489–526/s on 50. So the answer was a setting and a default sized from
   the concurrency, not a bugfix, and the write-up says plainly that the failure
   that started the question did not reproduce. A bigger pool costs Postgres
   connections too, so the budget (processes x pool against `max_connections`) is
   written down.

**Round 4 follow-ups**
1. **Add a field, don't change a meaning (#74).** Counting only the latest delivery
   would have made the dead-letter tab empty itself, but `deliveryCounts` and
   `status=FAILED` would then mean something else to every client, with no error to
   warn them. A new field can't break anyone. It has to come from the server,
   because a filtered, paginated list can't tell a client what it left out. And
   "latest" needs a tie-break: `(createdAt, id)`, the same order as pagination and
   replay, or two rows of the same millisecond could both claim it.
2. **The required check has to fail when it is skipped (#100).** GitHub skips a job
   when one it `needs` has failed, and counts a skipped required check as passed. So
   the job that sums up the shards runs `if: always()` and checks every result.
3. **Only the longest path sets the finish time (#100, #117).** CI jobs run side by
   side, so splitting the longest one (the tests) makes the whole run shorter, and
   caching a shorter one (Docker) does not.

**Phase 7**
1. **Encrypt or hash (#123).** An API key is only ever compared, so we store its
   hash and nobody can get the key back from it (ADR 0006). The worker needs the
   signing secret itself to sign, so the secret is encrypted instead, with
   AES-256-GCM and a key that is not in the database (`src/crypto/secret-box.ts`,
   ADR 0011). That protects a copy of the database, not a process that has the key.
2. **A multilevel feedback queue, and its price (#149).** A job whose endpoint is
   full drops one priority level before it waits again, so work that keeps being
   turned away ends up behind everybody's new work. Nobody has to know which
   application is the noisy one, because its jobs show it themselves. The price is
   that under lasting overload the lowest level can wait as long as newer work
   keeps every worker busy (`src/delivery/delivery.processor.ts`, ADR 0015).
3. **Measure a fix under the bad case (#149).** BullMQ keeps jobs without a
   priority in a plain list and `changePriority` searches all of it, so the cost is
   highest exactly when a backlog is long. The first version of the fix left new
   work in that list, and with 100,000 jobs waiting another application's first
   event took 232 s instead of 87 s, worse than no fix at all. Now every job gets
   a level and the list stays empty; only a backlog from before the upgrade is
   searched, once (`src/queue/queue.constants.ts`, ADR 0015).
4. **A bulkhead (#132).** A statistics request holds one of the API process's
   database connections (10 by default) while it runs. So at most 3 run at once,
   and one more is refused with 503 instead of waiting in a queue, which leaves
   connections for ingestion. The name comes from the walls that keep one flooded compartment from
   sinking a ship (`src/stats/stats.service.ts`).
5. **"Look, then act" is a race (#127, #128).** Two replay calls that both read
   first could both see an event as missed and both send it again. So a call locks
   the endpoint's row first and reads afterwards: in READ COMMITTED each statement
   sees what was committed when it began, so the second call sees the first one's
   deliveries (`src/events/replay-missed.service.ts`). "Retry now" has the same
   kind of race in Redis and solves it by adding the job first (nothing happens if
   it exists) and then waking it (`src/queue/delivery-queue.ts`).
6. **A cursor, not "repeat until nothing is left" (#127).** A backlog can be any
   size, so one call does a bounded piece of the work (500 events) and says where
   to go on. "Call again until it says 0" might never end: a replay that fails
   again at once is missed again, and the next call would pick it up. A cursor only
   moves forward, so one pass looks at each event once (ADR 0013).
7. **Retry-After is added to the jitter, not used instead of it (#129).** A busy
   receiver may tell a hundred deliveries "come back in 60 seconds", and waiting
   exactly that long would bring them all back in the same instant. So the next
   scheduled try waits what was asked, at most 24 h, plus our own random delay,
   which keeps them spread out (`src/delivery/retry-after.ts`, ADR 0004).
8. **A stateless cookie, and what it can't do (#130).** The cookie is the whole
   session: an expiry time and an HMAC over it, with a key made from the password,
   so the server stores nothing. The price is that one session can't be taken back:
   a copied cookie works for up to 12 h, or until the password changes, which ends
   all sessions. Revoking single sessions would need a store on the server
   (`dashboard/lib/session-token.ts`, ADR 0014).
9. **What TypeScript doesn't catch (#134).** A method whose return type is a
   response class doesn't compile when a field is missing, but compiles when there
   is one too many, because extra fields are only refused in object literals. Too
   many is the dangerous direction, for example a secret that slips into a `select`.
   So `docs/openapi.json` is a contract: a test calls every route and compares
   each answer with it (`test/openapi.e2e-spec.ts`,
   `test/helpers/schema-differences.ts`).
10. **"Not failed" is not "fine" (#132).** A timeout or a 5xx leaves a delivery
    `PENDING` while it is retried for hours, so counting failures alone would say
    all is well in the middle of an outage. So the statistics count what is being
    retried (`retrying`) and say since when the oldest untried delivery has waited
    (`waitingSince`), which is how a stopped worker shows. The overview page turns
    both into a sentence (`src/stats/stats.service.ts`, `dashboard/lib/overview.ts`).

**Phase 8**
1. **A transactional outbox (#158).** Disabling an endpoint and telling somebody about it
   are two things, and a crash between them would lose the second. So the event is not
   sent, it is *written*, in the same transaction that disables the endpoint: both
   happen or neither does. The normal delivery takes it from there
   (`src/delivery/endpoint-disabled-event.ts`, ADR 0016).
2. **A savepoint: undo one part, keep the rest (#158).** The record of an attempt must
   survive, because the request is already out. Without that record the job would send
   it again. The disabling and its event are in the same transaction, but behind a
   savepoint: when they fail, Postgres goes back to that point only, and the record is
   committed (`src/delivery/delivery-attempt.service.ts`).
3. **Not waiting for a query doesn't make it free (#161).** "When was the old key last
   used" is written beside the request, and nobody waits for it. But it still holds
   one of the 10 database connections, and behind a locked row it holds it for as long
   as the lock lasts. A few of those, and every request waits for a connection. `FOR NO
   KEY UPDATE SKIP LOCKED` gives up at once instead: this field may miss a minute
   (`src/auth/replaced-key-use.ts`).
4. **An overlap instead of a switch (#161).** A key can't be changed in two systems at
   the same moment, so replacing one at once always breaks something in between. For a
   while both keys work, and the owner can see when the old one falls silent. The
   price is that a leaked key also lives on, so an overlap has to be asked for, and
   the default is still "stops at once" (ADR 0006).
5. **A check that has never failed proves nothing (#157).** The chaos test found no lost
   event. That alone could also mean that it doesn't look properly. So the same run was
   made with the reconciler switched off, and it reported 402 lost events. The random
   kills come from a seed, so a failed run can be repeated
   ([CHAOS_TEST.md](CHAOS_TEST.md)).
6. **One door (#159).** Caddy ends TLS: it holds the certificates, and behind it
   everything speaks plain HTTP on a network that only the containers can reach. It is
   the only service with published ports. The login cookie is `Secure` although the
   dashboard itself never sees HTTPS (`docker-compose.prod.yml`,
   `docker/caddy/Caddyfile`).
7. **A backup is proven by a restore (#160).** `pg_restore --list` accepted a dump that
   was cut off at 60 %, because the list of contents stands at the beginning of the
   file. So each dump is read back in full, and CI restores one on every change. Two
   questions say how good a backup is: how much can be lost (here up to a day) and how
   long until it runs again (`docker/drill.sh`, ADR 0017).
8. **Redis needs no backup (#160).** After a restore, the database is a day older than
   the queue. Nothing has to be repaired: a job for a delivery that the database doesn't
   have does nothing, and the reconciler adds the jobs that are missing. This is what
   "Postgres is the source of truth" buys (ADR 0001).
9. **Understand a random failure, don't repeat it away (#177).** The second attempt
   passed, and "bad luck" was the easy answer. The log showed that the port was taken
   before anything of ours had used it, which led to the real cause.
10. **An index can decide how long a query waits (#178).** Inserting an event checks its
    foreign key, and for that it holds a weak lock on the application's row. An ordinary
    update goes together with that lock. Changing a column with a plain unique index
    does not, because another table could point at it. And while the stronger lock
    waits, new weak ones still get in, so with a steady stream of events its turn never
    comes. A partial unique index can't be pointed at, so the same `UPDATE` no longer
    has to wait (ADR 0006).
11. **Many small transactions instead of a big one (#185).** Deleting everything in one
    transaction is all or nothing, which sounds safest. But its duration grows with the
    history, and the limit of 5 s doesn't. In batches every step is short, holds its
    locks only for a moment, and stays done, so a delete that was cut off is finished by
    asking again. The price is that the history is half gone for a while, which is no
    loss for something that is being deleted. The `ORDER BY` in each batch is not about
    order: with it Postgres takes the index of that application, without it it may read
    everybody's rows (`src/common/delete-history.ts`).
12. **Prepare it on the side, then swap in one step (#188).** A restore fills a second
    database, and at the end the two change names in one transaction, so at every moment
    there is a complete database called `hookrelay`. Dropping the old one first and
    renaming after leaves a gap, and a power cut finds it. The backup does the same with
    files: a dump gets its name only when it is complete (`docker/backup.sh`).

## Open questions
- #162: may private vulnerability reports, Dependabot alerts and Dependabot security
  updates be switched on for the GitHub repository? Then #166 (the security policy) and
  #171 (Dependabot) can be merged. The policy promises a first answer within a week.
- Nothing else is blocking. See "Notes for review" below.

## Notes for review
- `npm audit --omit=dev` reports nothing, neither for the service nor for the
  dashboard (2026-12-28). For that, `package.json` lifts two packages that the Prisma
  CLI brings along (`overrides`: `effect` and `mysql2`). Take them out once Prisma asks
  for fixed versions itself. The full audit still lists 19 (18 moderate, 1 low), all in
  development tools (`glob` and `minimatch` under the Nest CLI and Jest)
- Updates that need a decision or some work: `ioredis` 6 (we use 5), Prisma 8 (a
  migration of its own) and TypeScript 7 (Nest's CLI and ts-jest don't take it yet)
- Found in round 4 and not fixed, from the review and not confirmed (none is
  reproduced; each would need measuring first):
  - BullMQ logged "Missing key for job ... moveToDelayed" errors once, under load
    while endpoints were being deleted. Not investigated further
  - Telegram allows a bot about 20 messages a minute to the same group, and the
    default rate for a TELEGRAM endpoint is 1 message a second (60 a minute): to a
    busy group Telegram will answer 429, which the delivery retries
- A third suspicion of that review, that slow name lookups fill libuv's thread
  pool, was confirmed and fixed in Phase 7 (#125). Its other half, that file
  operations would be delayed too, did not hold
- Known limits written down in round 4: a raised or removed rate limit reaches a
  waiting backlog only as its reserved slots come
  ([limitations.md](limitations.md), PLAN 5.6, ADR 0008;
  #104, closed as not planned, would change it); the dashboard's endpoint page
  doesn't know a replay made after it was loaded (while that one is pending, the
  API's 409 is shown as a message);
  the worker's health check shows a wedged worker but nothing restarts it (Docker never does, podman only with `--health-on-failure`), and
  it doesn't see a half-open Redis connection or a worker whose slots are all busy
  with slow attempts
- The 1,603 failed `POST /v1/events` seen once during the #44 load test were not
  reproduced in 10 runs at any pool size (`perf/db-pool.md`). Probably a stall of
  the shared machine or database; not proven
- Known from Phase 7 and left as it is:
  - A `429` with `Retry-After` whose record Postgres refuses is sent again after
    the usual pause for a refused record (2.5 to 5 s the first time), whatever the
    receiver asked for
  - Creating an endpoint while its application is being deleted may answer 500
    (read in the code, not reproduced)
- Known from Phase 8 and left as it is:
  - When storing the event about a disabled endpoint hangs *and* many deliveries to that
    endpoint fail at once, a few of them can go out twice (2 of 30 in a test, ADR 0016)
  - `docs/openapi.json` calls whole numbers `number`, not `integer`, so a generated
    client would accept 1.5 where the API answers 400
  - With Podman, a crashed container stays down until the next `up -d`, except Postgres
    and Redis: podman-compose ties the others to the migrations' container, which has
    ended by then. The server guide installs Docker, and says this about Podman
    ([running.md](running.md#in-containers))
  - Jest once said that a run "did not exit one second after the test run". It did not
    come back in about 220 runs, so the cause is unknown
- Not verified by anyone: a real Telegram chat; a real domain with a real certificate (CI
  checks HTTPS with certificates that Caddy signs itself); Docker on a rented server, a
  reboot or a power cut there, and a restore on a second machine; a screen reader;
  browsers other than Chrome; and old and new workers side by side during an upgrade
  (for the encryption change that must not happen at all, see
  [running.md](running.md#upgrading-from-a-version-without-encryption))

## Environment notes
- GitHub: https://github.com/Ziyadin23/Hookrelay (public).
- Local containers run on Podman via `podman-compose` (installed with
  `uv tool install podman-compose`). `docker compose` works with the same file.
