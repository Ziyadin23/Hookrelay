# Using the API

For developers who send events to Hookrelay and manage their endpoints through
its API.

The routes under `/v1` take `Authorization: Bearer <key>`: an application's API
key, or the admin key for `/v1/applications`. Full reference, with what every
route answers: **http://localhost:3000/docs** (OpenAPI). The same document is in
[openapi.json](openapi.json), to read without running anything or to generate a
client from.

## A first event

This needs a running API and worker
([Run it yourself](../README.md#run-it-yourself)). To see a delivery succeed, use
`http://localhost:4000` as the URL in step 2 and start the
[demo receiver](receiving-webhooks.md#a-demo-receiver) with the `secret` that
step answers with (a local address is allowed while `ALLOW_PRIVATE_URLS=true`,
as in `.env.example`).

```bash
export ADMIN_API_KEY=...   # the ADMIN_API_KEY you put in .env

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
#    limit it answers 429 with a Retry-After header (see Limits below).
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
```

After an outage, you can also replay everything an endpoint missed:
[Replaying what an endpoint missed](delivery.md#replaying-what-an-endpoint-missed).

## Routes

| Resource | Routes |
|---|---|
| Applications (admin key) | `POST/GET /v1/applications`, `GET/PATCH/DELETE /v1/applications/:id`, `POST …/:id/rotate-key` |
| Endpoints | `POST/GET /v1/endpoints`, `GET/PATCH/DELETE /v1/endpoints/:id`, `GET …/:id/secret`, `POST …/:id/secret/rotate`, `GET …/:id/deliveries`, `POST …/:id/test`, `POST …/:id/replay` |
| Events | `POST/GET /v1/events`, `GET /v1/events/:id`, `GET …/:id/attempts`, `POST …/:id/replay`, `POST …/:id/endpoints/:endpointId/replay`, `POST …/:id/endpoints/:endpointId/retry` |
| Statistics | `GET /v1/stats?hours=24` |
| Health (no key) | `GET /health` (liveness), `GET /health/ready` (503 if Postgres is down; Redis down = 200 `degraded`) |

**Lists** of applications, endpoints, events and an endpoint's deliveries are
cursor-paginated, newest first: `?limit=50&cursor=<nextCursor>` (`limit` is 1 to
100, default 20). Pass the `nextCursor` of one response back as `cursor`,
unchanged. It is opaque, so don't build or read it; a malformed one answers 400.
It marks a position, not a row, so it keeps working if that row has been deleted
([ADR 0007](adr/0007-cursor-pagination.md)). The attempts of an event come in one
answer, oldest first.

**404.** Another application's resources answer 404, and so does an ID in the
path that can't be one of ours (anything but 1 to 64 letters, digits, `_` and
`-`).

## Sending events

`payload` is any JSON object, and the request body may be up to 256 KB (over that,
`413`). It is stored, signed and delivered with the keys and values you sent, so
keys like `constructor` or `toString` are kept. Only the order of the keys can
change, and a number with more precision than a JavaScript double holds is
rounded ([Known limitations](limitations.md)). Input that can't be stored is
refused with a `400` that says where, instead of being cleaned up: nesting deeper
than 64 levels, a NUL character (U+0000) or an unpaired surrogate in any string or
key, a key named `__proto__`, and a number out of range (such as `1e999`). They
are 4xx and not 5xx because a producer retries a 5xx, and would send the same
event again and again.

## When Hookrelay disables an endpoint

Hookrelay disables an endpoint after five dead letters in a row, or a
`410 Gone`. To be told, create an endpoint that names the event type
`hookrelay.endpoint.disabled`, for example a Telegram chat:

```bash
curl -s -X POST localhost:3000/v1/endpoints \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"type":"TELEGRAM","telegram":{"botToken":"123456789:AAH...","chatId":"-1001234567890"},"eventTypes":["hookrelay.endpoint.disabled"]}'
```

The event's `data`:

```json
{
  "endpointId": "cm5xq2k3a0001",
  "destination": "https://example.com/webhooks",
  "description": "Warehouse",
  "reason": "Auto-disabled after 5 consecutive failed deliveries",
  "disabledAt": "2026-12-27T12:00:00.000Z"
}
```

- Only endpoints that **name** the type get it. An empty `eventTypes` (every
  type) does not include it, so that a receiver that doesn't know it can't be
  disabled because of it. For every event and this one too, create two
  endpoints.
- `destination` is the URL without its user info, query and fragment, which may
  hold a token; for a Telegram endpoint it is the chat ID. A token in the URL's
  **path** stays in it.
- `description` is `null` if the endpoint has none.
- A Telegram chat gets it as a few sentences instead of JSON, with a long
  address cut to 200 characters.
- How it is delivered: [Being told that an endpoint was
  disabled](delivery.md#being-told-that-an-endpoint-was-disabled).

## Test events

`POST /v1/endpoints/:id/test` stores an event of type `hookrelay.test` with the
payload `{"message":"This is a test event from Hookrelay."}` and one delivery, to
that endpoint only. It is then an ordinary delivery: the same signature, retries,
rate and concurrency limits and attempt log, so what you see is what a real event
would do. That includes auto-disable: a test that ends as a dead letter counts
towards it, and a successful one resets the count. Every event the API returns has
`isTest`, which is `true` only for these: the type name alone says nothing, since
you may send `hookrelay.test` events yourself. A disabled endpoint answers `409`.

## Statistics

`GET /v1/stats?hours=24` (1 to 168 hours, default 24) answers "is everything
being delivered, and if not, what needs me?" about the deliveries **created** in
that time:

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
  deliveries being retried, or that Hookrelay disabled (switching one off yourself
  does not put it in the list). Those that need a person come first: dead letters or
  disabled. A replay replaces a dead letter, so it no longer counts against the
  endpoint (unless the replay fails too), while `totals.failed` still counts what
  happened.

The list holds at most 10; `failingEndpointCount` says how many there are, and
`needsAttentionCount` how many of those need a person. Test sends are not counted.
It is all computed from the deliveries when you ask, which keeps a database
connection busy for a moment. So the answer can be `503`, for two reasons:

- Postgres cancels any query of it that runs longer than 2 s: ask for fewer
  hours.
- One API process computes at most 3 at the same time, so that statistics don't
  use up its connections and stop events from being accepted: try again in a
  moment.

## Endpoint URLs

With `ALLOW_PRIVATE_URLS=false` (the default), a URL whose host resolves to a
private or reserved address is refused, when the endpoint is saved and again on
every connection ([ADR 0009](adr/0009-ssrf-dns-pinning.md)).

A URL that the sending HTTP client could never use is refused with a `400` when
the endpoint is saved, under either `ALLOW_PRIVATE_URLS` setting: one that cannot
be parsed (an IPv6 zone id such as `[fe80::1%25eth0]`, `foo.0x1`, a zero width
joiner in the host) and one on a port that fetch refuses (25, 587, 2049, 5060,
6000 and the rest of the
[Fetch standard's list](https://fetch.spec.whatwg.org/#port-blocking)). An
endpoint stored before this check fails with one permanent attempt, not the whole
retry schedule.

A refused private address is reported as "URL resolves to a private or reserved
address" without the address itself, in the 400 and in the stored attempt
(`error`, `lastError`): the tenant picks the host name and the operator's DNS
answers it, so the address would leak the operator's internal names. It is in the
server log (`blockedAddress`).

### How host names are resolved

With the guard on, Hookrelay asks the name servers of `/etc/resolv.conf` itself
(c-ares), about the name as written: it doesn't read `/etc/hosts`, mDNS or the
search list. A lookup gives up after 5 s, and a failed one is retried like any
network error, with its reason in the attempt
(`ETIMEOUT: Could not resolve host "..."`). The usual `dns.lookup` isn't used: it
runs on Node's thread pool, two lookups at a time, so two names whose server never
answers would hold up every other one
([ADR 0012](adr/0012-resolve-host-names-with-c-ares.md)).

## Rotating an API key

`POST /v1/applications/:id/rotate-key` (admin key) answers with a new `apiKey`,
shown this one time. **The old key stops working at once.** That is what you want
if a key may have leaked.

To change a key without losing events, keep the old one for a while:

```bash
curl -s -X POST localhost:3000/v1/applications/<applicationId>/rotate-key \
  -H "Authorization: Bearer $ADMIN_API_KEY" -H 'content-type: application/json' \
  -d '{"keepOldKeyHours":24}'
```

Both keys work until `previousKeyExpiresAt`. `keepOldKeyHours` is 0 to 168 (a
week). Give your senders the new key within that time.

Before the time is over, `GET /v1/applications/:id` tells you whether anything
still sends with the old key: `previousKeyLastUsedAt` is when it was last used,
written at most once a minute, or `null` if it has not been used since the
rotation. Both fields are `null` once only the new key works.

Only one old key is kept. Rotating again ends an earlier overlap at once, so after
a leak, one rotation without a body stops every older key.

Send the body as JSON (`content-type: application/json`). Any other body is
refused, not ignored: ignoring it would stop the old key at once, the opposite of
what you asked for.

## Deleting an endpoint or an application

`DELETE /v1/endpoints/:id` deletes the endpoint with its deliveries and their
attempts. Your events stay. Until the answer, deliveries to it can still go out.

`DELETE /v1/applications/:id` (admin key) deletes the application with its
endpoints, events and deliveries. Its key stops working first, so the delete
waits only for the requests that are already running.

Both answer `204` once everything is gone. A long history is deleted in batches,
so the request takes as long as the work. On a laptop, with one delivery and one
attempt per event:

| History | endpoint | application |
|---|---|---|
| 100,000 | 3 s | 5 s |
| 1,000,000 | 30 s | 1 minute |

Let your client wait that long. If it gives up, the delete still goes on. Asking
again meanwhile is safe: the two share the work, and one of them answers `404`.

A delete that fails part of the way (a `5xx`, or the API restarted) keeps what it
has deleted. Ask again to finish it. Until then:

- an endpoint is still there and works as before, with part of its history gone;
- an application is still there, but without a working key: ask again, or get a
  new key with `rotate-key`.

## Rotating a signing secret

`POST /v1/endpoints/:id/secret/rotate` returns the new `secret` and
`previousSecretValidUntil`. Until then (24 hours) every delivery carries two
signatures, one per secret, so a receiver can switch with no downtime. Only
**one** old secret is kept: rotating again inside the 24 hours ends the earlier
overlap at once (the first old secret stops signing) and starts a new 24 hours for
the secret you just replaced. That is on purpose: if a secret leaks, rotate twice
and the leaked one is gone immediately; refusing the second rotation would leave
it valid for a day. Receivers still on the oldest secret after a second rotation
will answer 401, so wait for the first overlap to end unless you need it gone. Two
rotations at the same moment are safe: they run one after the other, and every
secret returned is stored.

## Limits

**Endpoint limit.** An application may have `MAX_ENDPOINTS_PER_APPLICATION`
endpoints (default 1,000), because every event is fanned out to all of them in one
transaction: at 1,000 an event takes about 0.4 s, and at 25,000 it fails.
Creating one more answers `409` ("An application can have at most N endpoints;
delete one first"). It is a conflict with the application's current state, not a
bad request, and deleting an endpoint makes room. Only creating is refused: an
application already over the limit (say, after the limit was lowered) keeps its
endpoints and keeps receiving events.

**Ingestion rate limit.** An application may send `INGEST_RATE_LIMIT_PER_SECOND`
events a second (default 100, also the burst size; `0` turns the limit off). Over
it, `POST /v1/events` answers `429` with a `Retry-After` header, in whole seconds.
Every request counts, an `Idempotency-Key` repeat included, and so does a test
event (`POST /v1/endpoints/:id/test`). Reading and replaying are not limited. If
Redis is down or slow, events are let through instead of refused
([ADR 0010](adr/0010-ingest-rate-limit-fail-open.md)).

How fast deliveries go out to one endpoint is a different limit: see
[How delivery works](delivery.md#one-slow-receiver-cant-hold-up-the-others).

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
