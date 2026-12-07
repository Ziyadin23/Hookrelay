# Hookrelay

An open-source webhook delivery service. Your app sends events to Hookrelay's API.
Hookrelay stores each one, responds right away, and delivers it to every subscribed
endpoint: signed, retried with backoff, and dead-lettered after the final attempt.

> **Status:** under construction. Phases 1–5 (foundation, delivery, reliability, production readiness, dashboard + Telegram) are done; see
> [`docs/PROGRESS.md`](docs/PROGRESS.md). The design is in [`docs/PLAN.md`](docs/PLAN.md).

## Quick start

Requires Node 22+ and Docker or Podman.

```bash
cp .env.example .env            # then set ADMIN_API_KEY to a long random string
docker compose up -d            # or: podman compose up -d
npm install                     # also generates the Prisma client
npx prisma migrate deploy
npm run start:dev               # API on http://localhost:3000
npm run start:worker:dev        # worker (separate terminal): sends the webhooks
```

```bash
# Create an application (admin key) and save its API key: it's shown only once
curl -s -X POST localhost:3000/v1/applications \
  -H "Authorization: Bearer $ADMIN_API_KEY" -H 'content-type: application/json' \
  -d '{"name":"Acme"}'

# Register an endpoint (app key)
curl -s -X POST localhost:3000/v1/endpoints \
  -H "Authorization: Bearer hr_..." -H 'content-type: application/json' \
  -d '{"url":"https://example.com/webhooks","eventTypes":["order.paid"]}'
```

```bash
# Send an event. Repeating the same Idempotency-Key within 24h returns the original (200)
curl -s -X POST localhost:3000/v1/events \
  -H "Authorization: Bearer hr_..." -H 'content-type: application/json' \
  -H 'Idempotency-Key: order-1001-paid' \
  -d '{"eventType":"order.paid","payload":{"orderId":1001,"amount":4999}}'

# See where it went and every HTTP attempt
curl -s localhost:3000/v1/events/<event id> -H "Authorization: Bearer hr_..."
curl -s localhost:3000/v1/events/<event id>/attempts -H "Authorization: Bearer hr_..."
```

### Try it with the demo receiver

`scripts/demo-receiver.ts` is a small receiver that verifies signatures with plain
`node:crypto` and ignores duplicate deliveries. Register an endpoint pointing at
`http://localhost:4000/webhooks`, then:

```bash
WEBHOOK_SECRET=whsec_... npm run demo:receiver              # the endpoint's secret
WEBHOOK_SECRET=whsec_... FAIL_RATE=0.5 npm run demo:receiver   # fails half the time
```

## Receiving webhooks

Every request carries [Standard Webhooks](https://www.standardwebhooks.com) headers:

| Header | Value |
|---|---|
| `webhook-id` | The event ID. The same on every retry: **use it to ignore duplicates** |
| `webhook-timestamp` | Unix seconds when this attempt was sent |
| `webhook-signature` | `v1,` + base64(HMAC-SHA256(key, `{id}.{timestamp}.{raw body}`)), where key = base64-decoded secret after `whsec_` |

Reject requests whose signature doesn't match or whose timestamp is more than 5
minutes off. The official `standardwebhooks` libraries work as-is; see
`scripts/demo-receiver.ts` for a dependency-free version. The body is:

```json
{ "id": "<event id>", "type": "order.paid", "timestamp": "2026-12-07T12:00:00.000Z", "data": { "orderId": 1001 } }
```

Delivery is **at-least-once**: a crash at the wrong moment can mean the same event
arrives twice, so receivers must be idempotent (dedupe on `webhook-id`).

## Retries and failures

| Receiver answers | What Hookrelay does |
|---|---|
| 2xx | Done (`SUCCEEDED`) |
| 5xx, 408, 429, timeout (10s), connection error | Retries after 5s, 5m, 30m, 2h, 5h, 10h, each with full jitter (a random delay up to that long) |
| Other 4xx, 3xx (redirects aren't followed) | Stops: `FAILED` (dead-letter) |

After the last attempt the delivery is `FAILED`. An endpoint is disabled after 5
dead-lettered deliveries in a row, with the reason recorded; re-enable it with
`PATCH /v1/endpoints/:id {"enabled":true}`. Replay a dead-lettered event with
`POST /v1/events/:id/replay`, or to a single endpoint with
`POST /v1/events/:id/endpoints/:endpointId/replay`.

## Telegram destination

Route events to a Telegram chat instead of a URL. Create a bot with
[@BotFather](https://t.me/BotFather), add it to your chat, and get the chat ID
(for example from `https://api.telegram.org/bot<token>/getUpdates` after sending
the bot a message):

```bash
curl -s -X POST localhost:3000/v1/endpoints \
  -H "Authorization: Bearer hr_..." -H 'content-type: application/json' \
  -d '{"type":"TELEGRAM","telegram":{"botToken":"123456789:AAH...","chatId":"-1001234567890"},"eventTypes":["order.refunded"]}'
```

Each event arrives as a readable message (type, ID, time, pretty-printed
payload). Retries, dead-lettering and replay work exactly as for HTTP endpoints.
Telegram endpoints default to 1 message per second, Telegram's per-chat limit.

## Dashboard

```bash
cd dashboard && cp .env.example .env.local   # API URL + an application's API key
npm install && npm run dev                   # http://localhost:3001
```

Events with delivery status, attempt history per event, endpoints with
enable/disable and their dead-letter queue, and replay buttons. See
[`dashboard/README.md`](dashboard/README.md).

## Running in containers

```bash
docker compose --profile app up -d --build   # postgres, redis, migrate, api, worker
```

Images: `docker build --target api|worker|migrate .`. API docs: http://localhost:3000/docs

## Development

| Command | What it does |
|---|---|
| `npm test` | Unit and integration tests. Integration tests need `docker compose up -d` |
| `npm run test:unit` / `test:e2e` | One project only |
| `npm run lint` | oxlint, with type-aware rules |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run db:migrate` | Create and apply a migration after editing `prisma/schema.prisma` |

Integration tests use a separate `hookrelay_test` database, which compose creates on
first start, and Redis DB 1, so they never touch your dev data.
