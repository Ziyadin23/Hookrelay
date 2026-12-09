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
  limits**, secret rotation with no downtime, SSRF protection
- **Dashboard** (Next.js), **OpenAPI docs**, JSON logs with request IDs, Docker
  images, CI

**Stack:** Node.js 22 · TypeScript (strict) · NestJS 12 · PostgreSQL 17 + Prisma 7 ·
Redis 7 + BullMQ · Jest + Supertest · Docker · GitHub Actions · Next.js 16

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
| Redis loses its data | Reconciler rebuilds the queue from PENDING deliveries |
| Worker dies before sending | BullMQ sees the job's lock expire; another worker runs it |
| Worker dies after sending, before recording | Job reruns and **sends again** (at-least-once); attempt recorded once |
| Two workers run the same attempt | Unique constraint + optimistic lock: one records it, the other rolls back |

</details>

## Quick start

Requires Node 22+ and Docker (or Podman).

```bash
git clone https://github.com/Ziyadin23/Hookrelay.git && cd Hookrelay
cp .env.example .env              # set ADMIN_API_KEY to a long random string
docker compose up -d              # Postgres + Redis
npm install                       # also generates the Prisma client
npx prisma migrate deploy
npm run start:dev                 # API on :3000, docs at http://localhost:3000/docs
npm run start:worker:dev          # in a second terminal: the worker
```

Or run everything in containers: `docker compose --profile app up -d --build`.

## Using the API

All routes are under `/v1` and take `Authorization: Bearer <key>`. Full reference:
**http://localhost:3000/docs** (OpenAPI).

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

# 3. Send an event: 202 Accepted. Repeating the Idempotency-Key within 24h
#    returns the original event (200 + Idempotent-Replayed: true), not a duplicate;
#    the same key with a different body is refused with 422.
curl -s -X POST localhost:3000/v1/events \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -H 'Idempotency-Key: order-1001-paid' \
  -d '{"eventType":"order.paid","payload":{"orderId":1001,"amount":4999}}'

# 4. Where did it go? Status per endpoint, and every HTTP attempt.
curl -s localhost:3000/v1/events/<eventId> -H "Authorization: Bearer $KEY"
curl -s localhost:3000/v1/events/<eventId>/attempts -H "Authorization: Bearer $KEY"

# 5. Dead letters for an endpoint, and replaying them.
curl -s "localhost:3000/v1/endpoints/<endpointId>/deliveries?status=FAILED" -H "Authorization: Bearer $KEY"
curl -s -X POST localhost:3000/v1/events/<eventId>/replay -H "Authorization: Bearer $KEY"
curl -s -X POST localhost:3000/v1/events/<eventId>/endpoints/<endpointId>/replay -H "Authorization: Bearer $KEY"
```

| Resource | Routes |
|---|---|
| Applications (admin key) | `POST/GET /v1/applications`, `GET/PATCH/DELETE /v1/applications/:id`, `POST …/:id/rotate-key` |
| Endpoints | `POST/GET /v1/endpoints`, `GET/PATCH/DELETE /v1/endpoints/:id`, `GET …/:id/secret`, `POST …/:id/secret/rotate`, `GET …/:id/deliveries` |
| Events | `POST/GET /v1/events`, `GET /v1/events/:id`, `GET …/:id/attempts`, `POST …/:id/replay`, `POST …/:id/endpoints/:endpointId/replay` |
| Health | `GET /health` (liveness), `GET /health/ready` (503 if Postgres is down; Redis down = 200 `degraded`) |

Lists are cursor-paginated: `?limit=50&cursor=<nextCursor>`. Another
application's resources answer 404.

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
| other 4xx, 3xx (redirects aren't followed) | `FAILED` immediately: same request, same answer |

Default schedule: **immediately, then 5s, 5m, 30m, 2h, 5h, 10h** (7 attempts),
set with `RETRY_SCHEDULE`. Each delay uses **full jitter**: a random wait between 0
and that delay, so retries after an outage don't all hit the receiver at once
([ADR 0004](docs/adr/0004-full-jitter.md)).

After the last attempt the delivery is `FAILED` (dead-letter). An endpoint with
**5 dead-lettered deliveries in a row** (`ENDPOINT_DISABLE_THRESHOLD`) is disabled,
with the reason recorded; a success resets the streak. Re-enable it with
`PATCH /v1/endpoints/:id {"enabled":true}` and replay what it missed. Rate-limited
deliveries wait for a token without using up an attempt.

Events, with their deliveries and attempts, are deleted after
`EVENT_RETENTION_DAYS` (default 30) by an hourly job; events with a delivery
still in progress are kept.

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
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest();
  return headers['webhook-signature'].split(' ').some((sig) => {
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
and the bot token is never returned by the API.

## Dashboard

```bash
cd dashboard && cp .env.example .env.local   # API URL + an application's API key
npm install && npm run dev                   # http://localhost:3001
```

It shows events with delivery status, attempt history per event, and endpoints
with their dead-letter queue, with buttons to enable/disable and replay. The API
key stays on the dashboard's server. See [`dashboard/README.md`](dashboard/README.md).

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
[cursor pagination](docs/adr/0007-cursor-pagination.md).
The full plan and every deviation from it: [`docs/PLAN.md`](docs/PLAN.md).

## Known limitations

- **Secrets at rest:** endpoint signing secrets and Telegram bot tokens are stored
  unencrypted (they must be readable to sign and send). Production would encrypt
  them with a KMS key.
- **SSRF:** private addresses are blocked on save and before each send, but
  `fetch` resolves DNS again when connecting, so DNS rebinding could get through.
  Fixing that needs pinning the connection to the checked IP.
- **No ordering** between events (see above), and **no per-application ingestion
  rate limit**.
- **Dashboard has no login:** it acts as one application. Keep it on a private
  network or behind an auth proxy.
- Postgres `jsonb` doesn't keep object key order, so payload keys may be
  reordered. Signatures are unaffected: we sign the exact bytes we send.
- Two simultaneous replay requests for the same event can create one extra
  delivery (receivers dedupe it).

## Development

| Command | |
|---|---|
| `npm test` | Unit + integration tests (run `docker compose up -d` first) against real Postgres and Redis |
| `npm run lint` · `npm run typecheck` · `npm run build` | oxlint (type-aware) · `tsc` · Nest build |
| `npm run db:migrate -- --name <change>` | New migration after editing `prisma/schema.prisma` |
| `docker build --target api\|worker\|migrate .` | Production images (non-root, ~330 MB) |

```
src/
  main.ts / worker.ts        two entry points, one codebase
  events/ endpoints/ applications/   API modules
  delivery/                  worker: attempt service, retry policy, classifier, sender, reconciler
  signing/ security/ rate-limit/     HMAC signing, SSRF guard, Redis token bucket
test/                        integration tests (mock receiver, fake Telegram, real worker)
dashboard/                   Next.js dashboard
loadtest/                    k6 script, measuring sink, cluster harness
docs/                        plan, progress, ADRs, load test
```

Integration tests simulate receivers that are down, slow, or answer with every
status class, plus crashes and concurrent workers.

## License

[MIT](LICENSE)
