# 0013: Replay what an endpoint missed in bounded calls, with a cursor

**Status:** accepted

## Context
A receiver was down. Some deliveries to it dead-lettered, and once the endpoint
was disabled, new events got no delivery to it at all. `POST /v1/events/:id/replay`
replays the failed deliveries of one event, so it takes one call per event, and
it sends nothing for the events that have no delivery (#127). The backlog can be
any size: hours of events, or everything retention still holds.

## Decision
`POST /v1/endpoints/:id/replay` with `{since, cursor?}` does a bounded piece of
the work per call, in one transaction, and says where to go on:

1. lock the endpoint's row (`FOR NO KEY UPDATE`; 404, or 409 if disabled);
2. read the next 500 events of the application after the cursor, oldest first by
   `(created_at, id)`, of every type;
3. keep the ones the endpoint subscribes to, without test events and without
   events that say this endpoint was disabled (see below), and read their
   deliveries to it: an event is replayed if there is none, or the latest one
   `FAILED`;
4. lock those events `FOR KEY SHARE SKIP LOCKED` and insert the deliveries;
5. commit, then queue the jobs.

It answers `{replayed, nextCursor}`. The cursor is the position of the last event
**looked at**, replayed or not, and null once a batch isn't full.

Why these locks:
- **The endpoint first, every read after it.** In READ COMMITTED each statement
  sees what was committed when it began. So a second call for the same endpoint
  waits for the lock, and its reads then see the first call's deliveries; it
  makes none of them again. `FOR NO KEY UPDATE` doesn't block ingestion, whose
  foreign key check takes `FOR KEY SHARE`, but it does block the worker's failure
  count for the endpoint. So the transaction has to be short.
- **The events, skipping locked ones.** The retention purge deletes old events
  after `SELECT ... FOR UPDATE SKIP LOCKED`; its rule is "whoever locks first
  wins, the other skips", and the replay follows it. Waiting for the purge
  instead would keep the endpoint locked, and then fail the foreign key for the
  whole batch.

## Not the events that say this endpoint was disabled
The event about a disabled endpoint (ADR 0016) has no delivery to that
endpoint, which was disabled by then. So a replay counted it as missed, and told
a repaired endpoint that it had just been disabled (#179). The replay now leaves
out the events of that type that name the endpoint in `endpointId`, a
producer's too.

Postgres looks into the payloads and returns only the ids, so the payloads of a
batch (up to 128 MB) are never loaded. The query asks which events *are* about
the endpoint. `NOT (that type AND that endpointId)` would look the same, and
also drop an event of that type with no `endpointId`: a missing key is NULL, and
`NOT NULL` is not true.

Replaying such an event by hand
(`POST /v1/events/:id/endpoints/:endpointId/replay`) still works: somebody asked
for exactly that one.

## Why a cursor, and not "call again until it says 0"
A caller could call until nothing is replayed. But a replay that fails again at
once (the receiver still answers 400 for that event) is missed again, so the next
call picks it up, and the loop never ends. A cursor moves forward through the
events whatever becomes of the replays, so one pass looks at each event once.
Another pass later is safe: what was delivered, or is still on its way, is left
alone.

## Why 500
Measured with Postgres 17 at its default settings on a 16-core machine, warm
cache, 6 million rows in `deliveries`: 100,000 events for an application with 10
endpoints, and 5,000 events for one with 1,000. The times are those of the
transaction, which is how long the endpoint stays locked.

| Events per call | 10 endpoints | 1,000 endpoints | 1,000 endpoints, worst plan |
|---|---|---|---|
| 100 | 34 ms | 105 ms | |
| 200 | 58 ms | 118 ms | 236 ms |
| 500 | 124 ms | 148 ms | 273 ms |
| 1,000 | 240 ms | 279 ms | 338 ms |

With 1,000 endpoints every event has 1,000 deliveries. The worst plan is what an
endpoint with a long history would get: Postgres finds its rows through the
`deliveries.event_id` index alone, reading 500,000 entries for 500 events and
keeping 500. (Measured by dropping the endpoint indexes.)

No new index is needed, which every ingested event would have to pay for. A
call stays far from the 5 s transaction timeout, the second of two at once
included (211 and 266 ms for the two at 500 in the worst plan). Queueing the jobs
adds up to 50 ms to the request. 1,000 events would fit too; 500 holds the lock
for less time and leaves more room on a slower machine. An outage of 10,000
events is 20 calls.

## Alternatives
- **A background job** that works through the backlog, so the caller asks once.
  It needs a table for its progress, a way to see it and to stop it, and crash
  recovery, all for something a person runs by hand after an outage.
- **One `INSERT ... SELECT`** over every event since `since`: the least code. But
  it is as big as the backlog: one long transaction holding the endpoint lock
  (failure counting waits meanwhile), a delivery row per event at once, their ids
  to carry out to the queue, and Prisma's 5 s transaction timeout.
- **A batch of events that need replaying** (filtered in SQL, until 500 are
  found), so no call is empty. But for an endpoint subscribed to a rare type, or
  one that missed little, one call would walk the whole table.

## Consequences
- The caller loops, and `replayed` can be 0 while `nextCursor` isn't null.
- While a call runs, this endpoint's failures can't be counted, and a second call
  for it waits.
- An event that is being accepted in the same moment in which the endpoint is
  enabled can be missed by both. Ingestion read the subscribed endpoints while
  this one was still disabled, and commits after the replay has read the events,
  so the replay says it has finished. Closing that window would take a lock on
  the ingestion path, which every event would pay for. So a script waits a few
  seconds between enabling and replaying, or replays twice.
- Replaying a single event (`POST /v1/events/:id/replay` or
  `.../endpoints/:endpointId/replay`) doesn't take the endpoint lock, so one at
  the same moment can make a second delivery of that event. The receiver drops
  it by `webhook-id`, like any duplicate (ADR 0003).
