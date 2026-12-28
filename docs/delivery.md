# How delivery works

For developers who send events through Hookrelay and want to know what it
promises: what gets sent, when it tries again, when it gives up, and how to send
again what didn't get through.

## Guarantees

**At-least-once.** When an event arrives, every enabled endpoint that is
subscribed to its type gets one delivery. An empty `eventTypes` subscribes to
every type except
[Hookrelay's own event about a disabled endpoint](#being-told-that-an-endpoint-was-disabled).
That delivery is tried until a 2xx is recorded or it's dead-lettered. In rare
cases (a crash between sending and recording) **the same event can arrive
twice**, so receivers must deduplicate on `webhook-id`
([Receiving webhooks](receiving-webhooks.md#deduplicating)). Exactly-once is
impossible without the receiver joining our transaction
([ADR 0003](adr/0003-at-least-once.md)).

A [chaos test](CHAOS_TEST.md) checks this under load: it kills the API, the
workers, Postgres and Redis while events keep coming, and no accepted event was
lost.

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
([ADR 0004](adr/0004-full-jitter.md)).

## A receiver can ask us to wait

A retryable answer may say when to come back, in a `Retry-After` header (whole
seconds or an HTTP date) or, from Telegram, as `retry_after` in the body of its
429. The next attempt then waits that long, 24 hours at most, **plus** the usual
random delay: so it doesn't come before the time asked for (unless you use Retry
now), and deliveries that were told the same thing don't come back in the same
instant. The schedule still decides how many attempts there are, and a value we
can't read is ignored. It holds back that one delivery, not the endpoint (see
[Known limitations](limitations.md)).

## Retry now

A failed delivery can wait hours for its next attempt. Once you have fixed the
receiver, `POST /v1/events/:id/endpoints/:endpointId/retry` brings that attempt
forward and answers `202` with the delivery. It adds no attempt and the rest of
the schedule stays, and it also overrides a wait the receiver asked for. The
endpoint's rate and concurrency limits still apply. A delivery that has finished,
or is already due (being sent, or waiting for a slot), answers `409`, and so does
a disabled endpoint. A `503` means the queue didn't confirm it: try again.

## Dead letters and auto-disable

After the last attempt the delivery is `FAILED` (dead-letter). An endpoint with
**5 dead-lettered deliveries in a row** (`ENDPOINT_DISABLE_THRESHOLD`) is
disabled, with the reason recorded; a success resets the streak. Re-enable it with
`PATCH /v1/endpoints/:id {"enabled":true}` and
[replay what it missed](#replaying-what-an-endpoint-missed). Rate-limited
deliveries wait for a token without using up an attempt (see
[Known limitations](limitations.md) for a limit that changes while they wait).

**410 Gone means stop.** An HTTP endpoint that answers it is disabled at once,
without waiting for five failures, and its `disabledReason` says so. Deliveries
still waiting for it are dead-lettered unsent when their turn comes. Fix the
receiver or the URL and enable it again as above. A late 410 from a URL the
endpoint no longer has does not disable it.

### Being told that an endpoint was disabled

When Hookrelay disables an endpoint, it sends an event
`hookrelay.endpoint.disabled` to the endpoints of the same application that name
that type ([what it contains and how to ask for it](api.md#when-hookrelay-disables-an-endpoint)).
It is an ordinary event: signed, retried, in the attempt log, and included when
you replay what an endpoint missed (unless it is about that endpoint).

It is written in the same transaction that disables the endpoint. Only the run
that switched the endpoint off writes it, so two dead letters at once send one
event, and switching an endpoint off yourself sends nothing. An endpoint that
names the type gets no event about itself, because it is disabled by then. An
endpoint that fails on this event can be disabled because of it, like any other.
That sends an event to the endpoints still enabled, so it always comes to an end.

The attempt that led to it is recorded even if the event can't be stored, or
storing it takes too long. Both the disabling and the event are undone then, and
the endpoint stays enabled until its next dead letter
([ADR 0016](adr/0016-an-event-when-an-endpoint-is-disabled.md)).

## One slow receiver can't hold up the others

At most `ENDPOINT_MAX_CONCURRENCY` attempts (default 5) to the same endpoint are
in flight at once, counted across all workers. A job that finds its endpoint full
is put back in the queue for a random time between a quarter of
`DELIVERY_TIMEOUT_MS` and all of it (2.5 to 10s at the default), without using up
an attempt. Without this, a receiver that never answers fills every worker slot,
and other applications' deliveries wait behind it. In a test with 5 worker slots,
a 2s timeout and 12 events for a hung receiver, an event for a healthy one took
3,955 ms before and about 40 ms after
([ADR 0008](adr/0008-endpoint-concurrency-leases.md)). A name server that never
answers can't either, with the SSRF guard on: looking a name up takes no thread
([ADR 0012](adr/0012-resolve-host-names-with-c-ares.md)).

Nor can a backlog. A job that finds its endpoint full goes one priority level
down, and a bulk replay starts one down, so new work is taken before a backlog
([ADR 0015](adr/0015-a-backlog-goes-last.md)). With 20,000 replayed events
waiting for one application's receiver, another application's event took about
10 s before and under 100 ms after. A level only puts a job behind others. Under
overload that lasts, jobs at the lowest level can wait; nothing is lost, because
the delivery stays `PENDING` in Postgres.

## Old events are deleted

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
Delivered and pending ones are left alone. Test events are left out, and so is
the event that says this endpoint was disabled: it would arrive just when the
endpoint works again. `since` needs a zone (`Z` or an offset like `+05:00`), and
a disabled endpoint answers 409, so enable it first. The deliveries go out at
the pace the endpoint's rate and concurrency limits allow.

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
skipped. The [dashboard](../dashboard/README.md) does the same from an endpoint's
page ("Replay missed events"). `POST /v1/events/:id/replay` does less: it replays
the `FAILED` deliveries of one event, so it sends nothing for an event that
arrived while the endpoint was disabled, which has no delivery at all.

<img src="images/endpoint-disabled.png" alt="A disabled endpoint's page in the dashboard: disabled after 5 failed deliveries in a row, with an Enable button, the Replay missed events panel and the list of dead letters.">
