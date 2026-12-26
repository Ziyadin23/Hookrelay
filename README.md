# Hookrelay

[![CI](https://github.com/Ziyadin23/Hookrelay/actions/workflows/ci.yml/badge.svg)](https://github.com/Ziyadin23/Hookrelay/actions/workflows/ci.yml)

An open-source **webhook delivery service**. Your app sends events to Hookrelay's
API; Hookrelay stores each one, answers right away, and delivers it to every
subscribed endpoint: **signed**, **retried with backoff**, **dead-lettered** after
the last attempt, and **replayable**. Endpoints can be HTTP URLs or Telegram
chats.

- **At-least-once delivery** that survives crashes of the API, the worker, or Redis
- **[Standard Webhooks](https://www.standardwebhooks.com) signatures** (HMAC-SHA256)
  with replay protection; the official verification libraries work as-is
- **Retries** on a configurable schedule with full jitter; permanent errors stop
  immediately
- **Dead-letter, replay, auto-disable** of failing endpoints, **per-endpoint rate
  and concurrency limits**, a **per-application ingestion limit**, secret rotation
  with no downtime, SSRF protection (checked when you save an endpoint and again on
  every connection)
- **Dashboard** (Next.js), **OpenAPI docs**, JSON logs with request IDs, Docker
  images, CI

**Stack:** Node.js 22.19+ · TypeScript (strict) · NestJS 12 · PostgreSQL 17 + Prisma 7 ·
Redis 7 + BullMQ · Jest + Supertest · Docker · GitHub Actions · Next.js 16

## Try it

With Docker or Podman, and nothing to configure:

```bash
docker compose -f docker-compose.demo.yml up --build     # or: podman compose ...
```

Then open <http://localhost:3001>. A `demo` service creates an application with
three receivers and sends an event every few seconds, so within a couple of
minutes you see deliveries succeed, a flaky receiver being retried, and a receiver
that is down have its deliveries dead-lettered and its endpoint disabled. After
two minutes it works again: follow it from the overview to its page, enable it
there and replay one of its dead letters. The API is on
<http://localhost:3000>, with its docs at `/docs`.

The demo has data and demo-only keys of its own, apart from your development
setup, and only your machine can reach it. `docker compose -f
docker-compose.demo.yml down -v` removes it. If port 3000 or 3001 is taken, set
`DEMO_API_PORT` or `DEMO_DASHBOARD_PORT`.

## Architecture

```mermaid
flowchart LR
    Producer[Your app] -->|"POST /v1/events"| API

    subgraph Hookrelay
        API["API<br/>(NestJS, stateless)"]
        PG[("PostgreSQL<br/>source of truth")]
        R[("Redis<br/>BullMQ: when to try")]
        W["Worker(s)<br/>one job = one attempt"]
        Rec["Reconciler<br/>every 30s"]
        D["Dashboard<br/>(Next.js)"]
    end

    API -->|"1 · one transaction:<br/>event + a delivery per subscribed endpoint"| PG
    API -->|"2 · after commit:<br/>enqueue attempt 1"| R
    R --> W
    W -->|"3 · is it still due?<br/>4 · record attempt + next state"| PG
    W -->|"5 · after commit:<br/>enqueue next attempt (with jitter)"| R
    Rec -->|"re-enqueue overdue PENDING deliveries"| R
    Rec --> PG
    W -->|"signed POST · 10s timeout"| Receiver[Customer endpoint]
    W -->|"sendMessage"| Telegram[Telegram chat]
    D -->|"server-side, API key never in browser"| API
```

The key idea: **Postgres holds every delivery's state; a Redis job is only a
reminder** to look at delivery X. So a lost job is found by the reconciler, a
duplicate job sees in Postgres that its attempt was already recorded, and a
crash at any point loses nothing ([ADR 0001](docs/adr/0001-postgres-source-of-truth.md)).
The API and the worker are two processes built from one codebase, so a slow
receiver can never slow down ingestion, and each scales on its own.

<details>
<summary>What happens if something crashes?</summary>

| Crash point | Result |
|---|---|
| API dies after commit, before enqueue | Event is safe; reconciler enqueues it within ~90s |
| Redis loses its data | Each worker re-creates the reconciler's schedule (and the cleanup's) within about a minute; the reconciler then rebuilds the queue from PENDING deliveries |
| Worker dies before sending | BullMQ sees the job's lock expire; another worker runs it |
| Worker dies after sending, before recording | Job reruns and **sends again** (at-least-once); attempt recorded once |
| Postgres refuses the record after sending | The worker logs an error and puts the job back in the queue to wait (5s, doubling up to 10 min), then **sends again**; it does not retry at once and the reconciler leaves it alone |
| Worker dies holding an endpoint's concurrency slot | The slot is a lease: it expires on its own `DELIVERY_TIMEOUT_MS` + 5s after it was taken, so the endpoint isn't blocked for good |
| Two workers run the same attempt | Unique constraint + optimistic lock: one records it, the other rolls back |

</details>

## Quick start

Requires Node 22.19 or newer and Docker (or Podman).

```bash
git clone https://github.com/Ziyadin23/Hookrelay.git && cd Hookrelay
cp .env.example .env              # then set ADMIN_API_KEY and SECRETS_ENCRYPTION_KEY in it
# each line prints a key to paste into .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"  # ADMIN_API_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"     # SECRETS_ENCRYPTION_KEY
docker compose up -d              # Postgres + Redis
npm install                       # also generates the Prisma client
npx prisma migrate deploy
npm run start:dev                 # API on :3000, docs at http://localhost:3000/docs
npm run start:worker:dev          # in a second terminal: the worker
```

Postgres (5432) and Redis (6379) are published on `127.0.0.1` only: Postgres has a
password written in `docker-compose.yml` and Redis has none, so they must not
answer on your network. Processes on the same machine (`npm run start:dev`, the
tests) reach them as `localhost`; the containers below use the service names.
Only the API's port 3000 is published on every interface, because it is the one
meant to be reached, and it has its own API-key authentication. The `api` and
`worker` containers restart on failure and after a reboot (`restart:
unless-stopped`) until you stop them yourself.

Or run all of it in containers: `docker compose --profile app up -d --build`
starts Postgres, Redis, the migrations, the **API** (port 3000), the **worker** and
the **dashboard** (<http://localhost:3001>, this machine only). The dashboard needs
two things in `.env`: `HOOKRELAY_API_KEY`, an application's key (step 1 below), and
`DASHBOARD_PASSWORD`. Without them it comes up and says so; add them and run the
command again. The containers read your `.env` too: every setting in
`.env.example` reaches them (the dashboard's, listed at the end, only the
dashboard; the rest with the app's own default when `.env` leaves it out), except
`NODE_ENV` (production in the images), `PORT` (fixed at 3000) and the two URLs (the
containers reach Postgres and Redis by service name). A test keeps the lists in
sync.

The worker has no HTTP port, so its health check is a heartbeat: while all of its
queue consumers are running it touches a file every 10 seconds, and the container's
check (`node dist/worker-healthcheck.js`, which an orchestrator can also run as an
exec probe) fails once the last beat is 30 seconds old. That catches a worker that is
up but wedged: a blocked event loop, or a consumer loop that has stopped. `docker
compose ps` then shows it `unhealthy`, and nothing restarts it for you. It does not
ask Redis or Postgres (that is readiness, which `GET /health/ready` answers for the
API). The beat needs a writable temp directory: mount a tmpfs on `/tmp` if you make
the root filesystem read-only. The check is in the compose file as well as the
Dockerfile because Podman builds OCI images by default, and those drop a Dockerfile
`HEALTHCHECK`; so are the API's and the dashboard's (`GET /health`).

Three settings in `.env.example` need care:

- **`ADMIN_API_KEY`** must be at least 32 characters, and the service refuses to
  start while it still begins with `change-me` (the placeholder in
  `.env.example`). Generate one with
  `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
- **`SECRETS_ENCRYPTION_KEY`** encrypts signing secrets and Telegram bot tokens in
  the database. It is 32 random bytes in base64 (not `base64url`), the same for every
  API and worker process, and the service refuses to start without it. Back it up:
  if it is lost, those secrets are lost ([Encryption at rest](#encryption-at-rest)).
- **`ALLOW_PRIVATE_URLS=true`** lets endpoints point at `localhost` while you
  develop. It also switches the SSRF guard off. Set it to `false` in production:
  when `NODE_ENV=production` and it is `true`, the API and the worker log a
  warning at startup. With it on, host names are looked up by the system
  resolver, so an endpoint whose name server never answers can delay other
  deliveries ([ADR 0012](docs/adr/0012-resolve-host-names-with-c-ares.md)).

## Using the API

All routes are under `/v1` and take `Authorization: Bearer <key>`. Full reference,
with what every route answers: **http://localhost:3000/docs** (OpenAPI). The same
document is in [docs/openapi.json](docs/openapi.json), to read without running
anything or to generate a client from.

```bash
# 1. Create an application (admin key). Save the apiKey: it's shown only once.
curl -s -X POST localhost:3000/v1/applications \
  -H "Authorization: Bearer $ADMIN_API_KEY" -H 'content-type: application/json' \
  -d '{"name":"Acme Shop"}'

export KEY=hr_...   # from the response

# 2. Register an endpoint. The response includes its signing secret (whsec_...).
curl -s -X POST localhost:3000/v1/endpoints \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/webhooks","eventTypes":["order.paid"],"rateLimitPerSecond":20}'

# 3. Does it work? Send a test event to this endpoint only, whatever types it
#    subscribes to: 202 with the event and its one delivery (see Test events below).
curl -s -X POST localhost:3000/v1/endpoints/<endpointId>/test -H "Authorization: Bearer $KEY"

# 4. Send an event: 202 Accepted. Repeating the Idempotency-Key within 24h
#    returns the original event (200 + Idempotent-Replayed: true), not a duplicate;
#    the same key with a different body is refused with 422. Over the ingestion
#    limit it answers 429 with a Retry-After header (see below).
curl -s -X POST localhost:3000/v1/events \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -H 'Idempotency-Key: order-1001-paid' \
  -d '{"eventType":"order.paid","payload":{"orderId":1001,"amount":4999}}'

# 5. Where did it go? Status per endpoint, and every HTTP attempt.
curl -s localhost:3000/v1/events/<eventId> -H "Authorization: Bearer $KEY"
curl -s localhost:3000/v1/events/<eventId>/attempts -H "Authorization: Bearer $KEY"

# 6. Dead letters for an endpoint, and replaying them. A replay is a new delivery,
#    so the failed one stays in this list, then with "hasNewerDelivery": true.
curl -s "localhost:3000/v1/endpoints/<endpointId>/deliveries?status=FAILED" -H "Authorization: Bearer $KEY"
curl -s -X POST localhost:3000/v1/events/<eventId>/replay -H "Authorization: Bearer $KEY"
curl -s -X POST localhost:3000/v1/events/<eventId>/endpoints/<endpointId>/replay -H "Authorization: Bearer $KEY"
# After an outage, everything the endpoint missed: see "Replaying what an endpoint missed".
```

| Resource | Routes |
|---|---|
| Applications (admin key) | `POST/GET /v1/applications`, `GET/PATCH/DELETE /v1/applications/:id`, `POST …/:id/rotate-key` |
| Endpoints | `POST/GET /v1/endpoints`, `GET/PATCH/DELETE /v1/endpoints/:id`, `GET …/:id/secret`, `POST …/:id/secret/rotate`, `GET …/:id/deliveries`, `POST …/:id/test`, `POST …/:id/replay` |
| Events | `POST/GET /v1/events`, `GET /v1/events/:id`, `GET …/:id/attempts`, `POST …/:id/replay`, `POST …/:id/endpoints/:endpointId/replay`, `POST …/:id/endpoints/:endpointId/retry` |
| Statistics | `GET /v1/stats?hours=24` |
| Health | `GET /health` (liveness), `GET /health/ready` (503 if Postgres is down; Redis down = 200 `degraded`) |

**Lists** are cursor-paginated, newest first: `?limit=50&cursor=<nextCursor>`
(`limit` is 1 to 100, default 20). Pass the `nextCursor` of one response back as
`cursor`, unchanged. It is opaque, so don't build or read it; a malformed one
answers 400. It marks a position, not a row, so it keeps working if that row has
been deleted ([ADR 0007](docs/adr/0007-cursor-pagination.md)).

**Test events.** `POST /v1/endpoints/:id/test` stores an event of type
`hookrelay.test` with the payload
`{"message":"This is a test event from Hookrelay."}` and one delivery, to that
endpoint only. It is then an ordinary delivery: the same signature, retries,
rate and concurrency limits and attempt log, so what you see is what a real
event would do. That includes auto-disable: a test that ends as a dead letter
counts towards it, and a successful one resets the count. Every event the API
returns has `isTest`, which is `true` only for these: the type name alone says
nothing, since you may send `hookrelay.test` events yourself. A disabled
endpoint answers `409`.

**Statistics.** `GET /v1/stats?hours=24` (1 to 168 hours, default 24) answers "is
everything being delivered, and if not, what needs me?" about the deliveries
**created** in that time:

- `totals` of `succeeded`, `failed` and `pending`, and the same per time bucket in
  `buckets` (5 minutes to 6 hours long, by the hours asked for), the empty ones
  included. `retrying` is the part of `pending` that has failed at least once:
  during an outage it grows hours before anything counts as `failed`.
- `latencyMs`: the p50 and p95 of the time from creation to success, retries
  included (`null` when nothing succeeded).
- `waitingSince`: when the oldest delivery without any attempt was created,
  however long ago. If that is long ago, the worker is probably not running, or a
  rate limit is too low.
- `failingEndpoints`: endpoints with dead letters that nobody has dealt with, with
  deliveries being retried, or that Hookrelay disabled (one you switched off
  yourself is not listed). Those that need a person come first: dead letters or
  disabled. A replay replaces a dead letter, so it no longer counts against the
  endpoint (unless the replay fails too), while `totals.failed` still counts what
  happened.

The list holds at most 10; `failingEndpointCount` says how many there are, and
`needsAttentionCount` how many of those need a person. Test sends are not counted.
It is all computed from the deliveries when you ask, which keeps a database
connection busy for a moment. So the answer can be `503`, for two reasons:

- Postgres cancels any query of it that runs longer than 2 s: ask for fewer
  hours.
- One API process computes at most 3 at the same time, so that statistics can't
  use up its connections and stop events from being accepted: try again in a
  moment.

**404.** Another application's resources answer 404, and so does an ID in the
path that can't be one of ours (anything but 1 to 64 letters, digits, `_` and
`-`).

**Rotating a signing secret.** `POST /v1/endpoints/:id/secret/rotate` returns the
new `secret` and `previousSecretValidUntil`. Until then (24 hours) every
delivery carries two signatures, one per secret, so a receiver can switch with no
downtime. Only **one** old secret is kept: rotating again inside the 24 hours
ends the earlier overlap at once (the first old secret stops signing) and starts
a new 24 hours for the secret you just replaced. That is on purpose: if a secret
leaks, rotate twice and the leaked one is gone immediately; refusing the second
rotation would leave it valid for a day. Receivers still on the oldest secret
after a second rotation will answer 401, so wait for the first overlap to end
unless you need it gone. Two rotations at the same moment are safe: they run one
after the other, and every secret returned is stored.

**Sending events.** `payload` is any JSON object up to 256 KB. It is stored,
signed and delivered exactly as sent, so keys like `constructor` or `toString`
are kept. Input that can't be stored is refused with a `400` that says where,
instead of being cleaned up: nesting deeper than 64 levels, a NUL character
(U+0000) or an unpaired surrogate in any string or key, a key named `__proto__`,
and a number out of range (such as `1e999`). They are 4xx and not 5xx because a
producer retries a 5xx, and would send the same event for ever.

**Endpoint URLs.** A URL that the sending HTTP client could never use is refused
with a `400` when the endpoint is saved, under either `ALLOW_PRIVATE_URLS`
setting: one that cannot be parsed (an IPv6 zone id such as `[fe80::1%25eth0]`,
`foo.0x1`, an invisible character in the host) and one on a port that fetch
refuses (25, 587, 2049, 5060, 6000 and the rest of the
[Fetch standard's list](https://fetch.spec.whatwg.org/#port-blocking)). An
endpoint stored before this check fails with one permanent attempt, not the
whole retry schedule.

A refused private address is reported as "URL resolves to a private or reserved
address" without the address itself, in the 400 and in the stored attempt
(`error`, `lastError`): the tenant picks the host name and the operator's DNS
answers it, so the address would leak the operator's internal names. It is in
the server log (`blockedAddress`).

**How host names are resolved.** With the guard on, Hookrelay asks the name
servers of `/etc/resolv.conf` itself (c-ares), about the name as written: it
doesn't read `/etc/hosts`, mDNS or the search list. A lookup gives up after 5 s,
and a failed one is retried like any network error, with its reason in the
attempt (`ETIMEOUT: Could not resolve host "..."`). The usual `dns.lookup` isn't
used: it runs on Node's thread pool, two lookups at a time, so two names whose
server never answers would hold up every other one
([ADR 0012](docs/adr/0012-resolve-host-names-with-c-ares.md)).

**Endpoint limit.** An application may have `MAX_ENDPOINTS_PER_APPLICATION`
endpoints (default 1,000), because every event is fanned out to all of them in
one transaction: at 1,000 an event takes about 0.4 s, and at 25,000 it fails.
Creating one more answers `409` ("An application can have at most N endpoints;
delete one first"). It is a conflict with the application's current state, not
a bad request, and deleting an endpoint makes room. Only creating is refused: an
application already over the limit (say, after the limit was lowered) keeps its
endpoints and keeps receiving events.

**Ingestion rate limit.** An application may send `INGEST_RATE_LIMIT_PER_SECOND`
events a second (default 100, also the burst size; `0` turns the limit off).
Over it, `POST /v1/events` answers `429` with a `Retry-After` header, in whole
seconds. Every request counts, an `Idempotency-Key` repeat included, and so does
a test event (`POST /v1/endpoints/:id/test`). Reading and replaying are not
limited. If Redis is down or slow, events are let through
instead of refused ([ADR 0010](docs/adr/0010-ingest-rate-limit-fail-open.md)).

## Delivery guarantees

**At-least-once.** Every event is delivered to every subscribed endpoint until a
2xx is recorded or it's dead-lettered. In rare cases (a crash between sending and
recording) **the same event can arrive twice**, so receivers must deduplicate on
`webhook-id`. Exactly-once is impossible without the receiver joining our
transaction ([ADR 0003](docs/adr/0003-at-least-once.md)).

**No ordering guarantee.** Retries mean event 2 can arrive before event 1. Use the
payload's own data or the envelope `timestamp` if order matters.

## Retries and failures

| Receiver answers | What happens |
|---|---|
| 2xx | `SUCCEEDED` |
| 5xx, 408, 429, timeout (10s), connection or DNS error | Retry |
| 410 Gone | `FAILED`, and an HTTP endpoint is disabled at once |
| other 4xx, 3xx (redirects aren't followed) | `FAILED` immediately: same request, same answer |

Default schedule: **immediately, then 5s, 5m, 30m, 2h, 5h, 10h** (7 attempts),
set with `RETRY_SCHEDULE`. Each delay uses **full jitter**: a random wait between 0
and that delay, so retries after an outage don't all hit the receiver at once
([ADR 0004](docs/adr/0004-full-jitter.md)).

**A receiver can ask us to wait.** A retryable answer may say when to come back,
in a `Retry-After` header (whole seconds or an HTTP date) or, from Telegram, as
`retry_after` in the body of its 429. The next attempt then waits that long, 24
hours at most, **plus** the usual random delay: it is never early, and
deliveries that were told the same thing don't come back in the same instant.
The schedule still decides how many attempts there are, and a value we can't
read is ignored. It holds back that one delivery, not the endpoint (see Known
limitations).

**Retry now.** A failed delivery can wait hours for its next attempt. Once you
have fixed the receiver,
`POST /v1/events/:id/endpoints/:endpointId/retry` brings that attempt forward and
answers `202` with the delivery. It adds no attempt and the rest of the schedule
stays, and it also overrides a wait the receiver asked for. The endpoint's rate
and concurrency limits still apply. A delivery that has finished, or is already
due (being sent, or waiting for a slot), answers `409`, and so does a disabled
endpoint. A `503` means the queue didn't confirm it: try again.

After the last attempt the delivery is `FAILED` (dead-letter). An endpoint with
**5 dead-lettered deliveries in a row** (`ENDPOINT_DISABLE_THRESHOLD`) is disabled,
with the reason recorded; a success resets the streak. Re-enable it with
`PATCH /v1/endpoints/:id {"enabled":true}` and
[replay what it missed](#replaying-what-an-endpoint-missed). Rate-limited
deliveries wait for a token without using up an attempt (see Known limitations
for a limit that changes while they wait).

**410 Gone means stop.** An HTTP endpoint that answers it is disabled at once,
without waiting for five failures, and its `disabledReason` says so. Deliveries
still waiting for it are dead-lettered unsent when their turn comes. Fix the
receiver or the URL and enable it again as above. A late 410 from a URL the
endpoint no longer has does not disable it.

**One slow receiver can't hold up the others.** At most `ENDPOINT_MAX_CONCURRENCY`
attempts (default 5) to the same endpoint are in flight at once, counted across
all workers. A job that finds its endpoint full is put back in the queue for a
random time between a quarter of `DELIVERY_TIMEOUT_MS` and all of it (2.5 to 10s
at the default), without using up an attempt. Without this, a receiver that
never answers fills every worker slot, and other applications' deliveries wait
behind it. In a test with 5 worker slots, a 2s timeout and 12 events for a hung
receiver, an event for a healthy one took 3,955 ms before and about 40 ms after
([ADR 0008](docs/adr/0008-endpoint-concurrency-leases.md)). A name server that
never answers can't either, with the SSRF guard on: looking a name up takes no
thread ([ADR 0012](docs/adr/0012-resolve-host-names-with-c-ares.md)).

Nor can a backlog. A job that finds its endpoint full goes one priority level
down, and a bulk replay starts one down, so work that hasn't been turned away is
taken first ([ADR 0015](docs/adr/0015-a-backlog-goes-last.md)). With 20,000
replayed events waiting for one application's receiver, another application's
event took about 10 s before and under 100 ms after.

Events, with their deliveries and attempts, are deleted after
`EVENT_RETENTION_DAYS` (default 30) by an hourly job; events with a delivery
still in progress are kept.

## Replaying what an endpoint missed

After an outage, replay everything the endpoint should have had since a time:

```bash
curl -s -X POST localhost:3000/v1/endpoints/<endpointId>/replay \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"since":"2026-12-24T10:00:00Z"}'
# 202 {"replayed":37,"nextCursor":null}
```

It goes through the application's events since then, oldest first. Each one the
endpoint is subscribed to gets a new delivery if the latest delivery to this
endpoint `FAILED`, or if there is none: the event arrived while the endpoint was
disabled, or before it existed (so this also backfills a new endpoint).
Delivered and pending ones are left alone, and test events are never replayed.
`since` needs a zone (`Z` or an offset like `+05:00`), and a disabled endpoint
answers 409, so enable it first. The deliveries go out at the pace the
endpoint's rate and concurrency limits allow.

A script that enables an endpoint and replays at once should wait a few seconds
in between, or run the replay a second time. An event that is being accepted in
that very moment can be missed by both: ingestion still saw the endpoint
disabled, and the replay can't see the event yet, so it says it has finished. A
second run sends only what is still missing.

One call looks at 500 events at most, of any type, so `replayed` can be 0 with
more still to come. While `nextCursor` isn't null, call again with it as
`cursor` and the same `since`:

```bash
body='{"since":"2026-12-24T10:00:00Z"}'
while [ -n "$body" ]; do
  res=$(curl -fsS -X POST localhost:3000/v1/endpoints/<endpointId>/replay \
    -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d "$body") || break
  echo "$res"
  # Empty once nextCursor is null, which ends the loop.
  body=$(jq -c 'select(.nextCursor) | {since: "2026-12-24T10:00:00Z", cursor: .nextCursor}' <<<"$res")
done
```

Running it again later is safe: what was delivered, or is still on its way, is
skipped. The [dashboard](#dashboard) does the same from an endpoint's page
("Replay missed events"). `POST /v1/events/:id/replay` does less: it replays the
`FAILED` deliveries of one event, so it sends nothing for an event that arrived
while the endpoint was disabled, which has no delivery at all.

## Verifying webhooks (for receivers)

Every request carries [Standard Webhooks](https://www.standardwebhooks.com) headers:

| Header | Value |
|---|---|
| `webhook-id` | The event ID, the same on every retry. **Deduplicate on it.** |
| `webhook-timestamp` | Unix seconds when this attempt was sent |
| `webhook-signature` | `v1,<base64 HMAC-SHA256(key, "{id}.{timestamp}.{raw body}")>`; key = base64-decoded secret after `whsec_`. During a secret rotation it carries two space-separated signatures. |

Body:

```json
{ "id": "<event id>", "type": "order.paid", "timestamp": "2026-12-07T12:00:00.000Z", "data": { "orderId": 1001 } }
```

Verify against the **raw** body (before JSON parsing), compare in constant time,
and reject timestamps more than 5 minutes old or in the future (replay
protection). In Node, with no dependencies:

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret: string, headers: Record<string, string>, rawBody: string): boolean {
  const id = headers['webhook-id'], ts = headers['webhook-timestamp'];
  // Not `> 300`: a missing or garbled timestamp is NaN, and passes that.
  if (!(Math.abs(Date.now() / 1000 - Number(ts)) <= 300)) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest();
  return (headers['webhook-signature'] ?? '').split(' ').some((sig) => {
    const received = Buffer.from(sig.replace(/^v1,/, ''), 'base64');
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
}
```

The official `standardwebhooks` libraries (many languages) work unchanged.
[`scripts/demo-receiver.ts`](scripts/demo-receiver.ts) is a complete receiver with
deduplication: `WEBHOOK_SECRET=whsec_... npm run demo:receiver` (add
`FAIL_RATE=0.5` to watch retries).

## Telegram destination

Create a bot with [@BotFather](https://t.me/BotFather), add it to the chat, and
find the chat ID (e.g. via `https://api.telegram.org/bot<token>/getUpdates`):

```bash
curl -s -X POST localhost:3000/v1/endpoints \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"type":"TELEGRAM","telegram":{"botToken":"123456789:AAH...","chatId":"-1001234567890"},"eventTypes":["order.refunded"]}'
```

Each event arrives as a readable message. Retries, dead-letter and replay work as
for HTTP. Telegram endpoints default to 1 message/s (Telegram's per-chat limit),
and the bot token is stored encrypted and never returned by the API.

## Dashboard

```bash
cd dashboard && cp .env.example .env.local   # API URL, an application's key, a password
npm install && npm run dev                   # http://localhost:3001
```

It opens on an overview: whether everything is being delivered, what needs you,
and a chart of deliveries over time. It also shows events with delivery status
(filter by exact event type), attempt history per event, and endpoints with
their dead-letter queue. You can create, edit and delete endpoints there, show
and rotate their signing secrets, enable and disable them, send them a test
event, retry a waiting delivery now, and replay: failed deliveries, or
everything an endpoint missed. The API key stays on the dashboard's server. It
works with either way of running the backend: `HOOKRELAY_API_URL` is
`http://localhost:3000` for `npm run start:dev` and for the containers alike,
and the key is the `apiKey` of an application (step 1 of the walkthrough above,
not the admin key). It has a Docker image too, which `docker compose --profile
app` and the [demo](#try-it) use. It follows the system's light or dark setting.

It asks for a password first (`DASHBOARD_PASSWORD`, at least 12 characters): one
for everyone, since the dashboard acts as one application. Without one it only
says what to set, and shows no data. Behind a proxy with its own login,
`DASHBOARD_LOGIN=off` switches it off.

For a production build: `npm run build && npm start` (port 3001). It listens on
every interface and speaks plain HTTP, so put HTTPS in front before anyone else
can reach it (or keep it to this machine: `npm start -- -H 127.0.0.1`). What the
login protects against, and what a proxy has to pass on:
[`dashboard/README.md`](dashboard/README.md).

## Encryption at rest

Endpoint signing secrets and Telegram bot tokens are encrypted (AES-256-GCM) with
`SECRETS_ENCRYPTION_KEY` before they are stored. They can't be hashed like API keys,
because the worker needs the value itself to sign and to send
([ADR 0011](docs/adr/0011-encrypt-secrets-at-rest.md)).

**It protects** against whoever gets a copy of the database (a dump, a backup, a
replica) or read-only access to it: they get no usable secret or token.

**It does not protect:**

- against someone who controls an API or worker process, which has the key;
- against someone who can write to the database. A ciphertext copied into another
  application's row does not decrypt, but a writer can replace an application's API
  key hash and then read its secrets through the API;
- anything else stored. Event payloads, chat IDs, the start of each receiver's
  response and endpoint URLs are readable, even a URL with a token in it;
- plain copies made before an upgrade. Old backups, the write-ahead log and disk
  space that Postgres has not reused yet can still hold the old values. If one of
  those may have leaked, rotate the secrets and replace the bot tokens.

### Upgrading from a version without encryption

The order matters. **An old worker can't read encrypted values, and does not notice:**
it signs with the encrypted text, and puts it in the Telegram URL as the bot token.
The requests are refused, so those deliveries fail for good and count towards
disabling the endpoint. So stop every old API and worker process before a new one
starts, and don't go back to the old version afterwards.

1. Generate a key and add it to `.env`, before anything else (with the new code in
   place, `docker compose` refuses every command, `stop` included, while it is
   missing):

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   # in .env:  SECRETS_ENCRYPTION_KEY=<what it printed>
   ```

2. Stop **all** old API and worker processes.
3. Get the new code, and start the new API and worker.
4. Encrypt the values already stored. This is safe while the service runs, and safe to
   run twice.

With npm on the host (stop both processes before the pull: `start:dev` restarts them
as soon as the code changes):

```bash
git pull && npm ci && npx prisma migrate deploy && npm run build
npm run start:prod              # in a second terminal: npm run start:worker:prod
npm run secrets:encrypt         # in a third
```

With containers:

```bash
docker compose --profile app stop api worker
git pull
docker compose --profile app up -d --build
docker compose --profile app exec api npm run secrets:encrypt
```

The last command says what it did, for example
`Endpoints checked: 12, rewritten: 12, failed: 0.` If it can't convert an endpoint, it
names it with the reason and exits with 1; run it again once that is fixed.

### Changing the key

1. In `.env`, set `SECRETS_ENCRYPTION_KEY` to a new key and
   `SECRETS_ENCRYPTION_KEY_PREVIOUS` to the old one, which is then only used to read.
2. Restart **every** API and worker process (containers:
   `docker compose --profile app up -d`), so that all of them have both keys. One that
   still has only the old key can't read what the others write: it holds those
   deliveries until it is restarted.
3. Rewrite everything with the new key: `npm run secrets:encrypt` on the host, or
   `docker compose --profile app exec api npm run secrets:encrypt`. Go on only when it
   says `failed: 0`.
4. Remove `SECRETS_ENCRYPTION_KEY_PREVIOUS` and restart every process again.

Keep the old key for as long as you keep backups made while it was in use.

### Backing up the key

Keep a copy somewhere other than the database backups: a backup stored next to its key
is as good as plain text.

**If the key is lost, the secrets are lost.** With a new key in place the service runs,
but it sends nothing to an endpoint whose secret or token it can't read. Those
deliveries wait, without counting against the endpoint, and go out by themselves (within
10 minutes) once the values are replaced:

- HTTP endpoints: rotate the secret **twice**, and give the receiver the second one.
  After only one rotation the unreadable old secret still has to sign for 24 hours, so
  the deliveries go on waiting.
- Telegram endpoints: `PATCH` them with the bot token and chat ID. Rotate their signing
  secret twice too: nothing uses it, but `secrets:encrypt` reports it until you do.

## Database connections

Every API and worker process keeps a pool of connections to Postgres, and Postgres
refuses new ones past `max_connections` (100 by default, 3 of them reserved for
superusers). `DATABASE_POOL_SIZE` is the most one process holds open; `0` (the
default) is automatic: **10 for the API**, and for the worker
**`WORKER_CONCURRENCY` (at least 10)**, because each running job reads its delivery
and later records the attempt, and with fewer connections than jobs they queue for
one. The load test measured that cost: a worker running 50 jobs on 10 connections
delivered about 300-340 events/s, and on 50 connections about 490-526/s
([docs/perf/db-pool.md](docs/perf/db-pool.md)).

Budget, so the sum stays under `max_connections`:

    API processes x API pool  +  workers x worker pool  +  about 5 (migrations, psql, backups)

For example 2 API processes at 10 and one worker at 50 is 70 of 97 usable. Four APIs
and two workers at 50 would be 140: raise `max_connections` on Postgres, lower
`WORKER_CONCURRENCY` or `DATABASE_POOL_SIZE`, or put PgBouncer in front. If a process
asks for a connection and none is free it waits; Prisma gives up on a transaction that
waited 2 seconds and the request fails with "Unable to start a transaction". The load
test could not produce that with a pool that was only too small (the waits are
milliseconds); it takes a database that stalls.

## Performance

On one laptop (Ryzen 7 5800H) with 4 API processes and 2 workers, at a
**sustained 400 events/s**: API p95 **111 ms**, zero errors, delivery keeping pace,
and **p95 217 ms from "accepted" to "received"**. One API process maxes out at
~237 req/s (CPU-bound; about 28% of that is Prisma), and the API scales
horizontally. The load test also found and fixed a hot-row lock that
serialised workers. Details, method and reproduction:
[`docs/LOAD_TEST.md`](docs/LOAD_TEST.md).

## Design decisions

Short ADRs in [`docs/adr/`](docs/adr/):
[Postgres as source of truth](docs/adr/0001-postgres-source-of-truth.md) ·
[why BullMQ](docs/adr/0002-bullmq.md) ·
[why at-least-once](docs/adr/0003-at-least-once.md) ·
[why full jitter](docs/adr/0004-full-jitter.md) ·
[one job per attempt](docs/adr/0005-one-job-per-attempt.md) ·
[SHA-256 for API keys](docs/adr/0006-api-key-hashing.md) ·
[encrypting secrets at rest](docs/adr/0011-encrypt-secrets-at-rest.md) ·
[cursor pagination](docs/adr/0007-cursor-pagination.md) ·
[per-endpoint concurrency leases](docs/adr/0008-endpoint-concurrency-leases.md) ·
[connecting to the checked address (DNS pinning)](docs/adr/0009-ssrf-dns-pinning.md) ·
[the ingestion limit fails open](docs/adr/0010-ingest-rate-limit-fail-open.md) ·
[resolving host names without threads](docs/adr/0012-resolve-host-names-with-c-ares.md) ·
[one password and a stateless cookie for the dashboard](docs/adr/0014-dashboard-login.md) ·
[a backlog goes last](docs/adr/0015-a-backlog-goes-last.md).
The full plan and every deviation from it: [`docs/PLAN.md`](docs/PLAN.md).

## Known limitations

- **Secrets at rest** are encrypted with a key from the environment, not a KMS. That
  protects a copy of the database, not a process that has the key or someone who can
  write to the database, and event payloads are not encrypted
  ([Encryption at rest](#encryption-at-rest)).
- **No ordering** between events (see above).
- **Large integers lose precision.** The API reads the body with `JSON.parse`, so
  an integer beyond 2^53 can be rounded to the nearest number a JavaScript double
  holds before we store it: `12345678901234567890` is delivered as
  `12345678901234567000`. Send such values as strings.
- **Per-endpoint throughput is capped.** At most `ENDPOINT_MAX_CONCURRENCY`
  requests to one endpoint are in flight at once, so its throughput is about that
  number divided by the receiver's response time: a receiver that takes 500 ms
  gets about 10 deliveries a second at the default of 5. The setting is global
  (there is no per-endpoint override), and jobs waiting for a free slot check
  again by polling; those turned away most often are taken last.
- **A rate limit that changes while deliveries wait.** A delivery that cannot go
  yet reserves a slot in the endpoint's limit and sleeps until it, so a backlog
  costs nothing while it waits. New deliveries use the new limit at once. A
  lowered limit reaches the backlog too: at its slot each waiting delivery takes
  a token at the new rate. A raised or removed limit does not hurry it: the
  deliveries already waiting stay asleep until their reserved slots, so that
  backlog drains at the old pace. Disabling the endpoint is the same: its waiting
  deliveries are dead-lettered as their slots come, not at once.
- **`Retry-After` holds back one delivery, not the endpoint.** Only the delivery
  that was told to wait waits: others to the same endpoint still go out when they
  are due, are told the same, and use up an attempt doing it. A
  `rateLimitPerSecond` slows the whole endpoint, but only down to 1 a second,
  which is still more than Telegram allows a bot in a group (about 20 a minute).
- **The dashboard's login is one shared password:** no user accounts and no audit
  trail. A stolen session cookie works until it expires (12 h) or the password
  changes, and someone flooding it with wrong passwords can keep you from logging
  in until they stop ([ADR 0014](docs/adr/0014-dashboard-login.md)).
- Postgres `jsonb` doesn't keep object key order, so payload keys may be
  reordered. Signatures are unaffected: we sign the exact bytes we send.
- Two replay requests for the same event at the same moment can create one extra
  delivery, and so can one while the endpoint's missed events are being replayed
  (receivers dedupe it).

## Development

| Command | |
|---|---|
| `npm test` | Unit + integration tests (run `docker compose up -d` first) against real Postgres and Redis |
| `npm run lint` · `npm run typecheck` · `npm run build` | oxlint (type-aware) · `tsc` · Nest build |
| `npm run format` · `npm run format:check` | Prettier: rewrite · only check, on the files CI checks |
| `npm run check` | What CI's `Lint, typecheck, build, test` check covers: format check, lint, typecheck, build, `openapi:check`, tests (needs `docker compose up -d`) |
| `npm run openapi` | Rewrite `docs/openapi.json` after changing a route, a request or a response; CI fails while it is out of date |
| `npm run check:dashboard` | What CI's dashboard job runs (after `npm ci` in `dashboard/`) |
| `npm run db:migrate -- --name <change>` | New migration after editing `prisma/schema.prisma` |
| `docker build --target api\|worker\|migrate .` | Production images (non-root, ~330 MB) |
| `docker build dashboard` | The dashboard's image (Next.js standalone, non-root) |

```
src/
  main.ts / worker.ts        two entry points, one codebase
  events/ endpoints/ applications/   API modules
  delivery/                  worker: attempt service, retry policy, classifier, sender, reconciler
  signing/ security/ rate-limit/     HMAC signing, SSRF guard, Redis limiters
  crypto/                    encryption of stored secrets and bot tokens
test/                        integration tests (mock receiver, fake Telegram, real worker)
scripts/                     the demo service and a demo receiver
dashboard/                   Next.js dashboard
loadtest/                    k6 script, measuring sink, cluster harness
docs/                        plan, progress, ADRs, load test
```

Integration tests simulate receivers that are down, slow, or answer with every
status class, plus crashes and concurrent workers.

## License

[MIT](LICENSE)
