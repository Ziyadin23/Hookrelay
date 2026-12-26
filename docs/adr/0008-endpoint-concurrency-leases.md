# 0008: Limit in-flight attempts per endpoint with leases in Redis

**Status:** accepted

## Context
All deliveries share one queue. Each job holds a worker slot
(`WORKER_CONCURRENCY` per worker process, 10 by default) until the receiver
answers or `DELIVERY_TIMEOUT_MS` (10s) runs out. A receiver that accepts the
connection and never answers holds a slot for the whole timeout on every
attempt. A burst of events for it fills every slot, and other applications'
deliveries wait behind it (#44).

The end-to-end test reproduces it with 5 worker slots and a 2s timeout.
Application A's receiver never answers and gets 12 events. Application B's
healthy receiver gets one event right after:

| | B's event is delivered |
|---|---|
| before | 3,955 ms after it was accepted, behind A's hung requests |
| after | 37-47 ms (three runs), while A's hung requests are still open |

## Decision
At most `ENDPOINT_MAX_CONCURRENCY` attempts (default 5) to one endpoint are in
flight at the same time, counted across every worker process.

An endpoint's slots are **leases** in a Redis sorted set,
`hookrelay:inflight:<endpointId>`. Each member is a unique token, and its score
is the moment the lease expires, by Redis's own clock (`TIME`). Taking a slot is
one Lua script: drop the expired leases, refuse if as many as the limit remain,
otherwise add a lease. It is one script so that two workers can't both see "one
slot left" and both take it. Giving a slot back is one `ZREM`.

A lease lasts `DELIVERY_TIMEOUT_MS` + 5s. The send ends by the timeout, but the
timeout is measured from when the request starts, and a busy event loop can fire
a timer late. If the lease ended first, the slot would go to another job while
its send was still running.

A job that finds its endpoint full is **put back**, not failed. It goes through
`moveToDelayed` and `DelayedError`, the same as for the rate limit. Nothing is
sent, and the job uses neither a delivery attempt nor a BullMQ retry. It waits a
random time between a quarter of the delivery timeout and the whole timeout (2.5
to 10s at the defaults), then looks again:

- The ceiling is how long a slot can be held, so waiting longer can't find the
  endpoint any freer.
- The floor stops a job from spinning: at most four checks per timeout per job,
  however many are waiting.
- The randomness spreads the waiting jobs out instead of waking them together.

The order inside one attempt matters:
1. Check Postgres: is the attempt still due, is the endpoint enabled?
2. Take the slot. If the endpoint is full nothing has been spent, so a job that
   is put back costs the rate limiter nothing, however often it comes back.
3. Take the rate-limit token. A job told to wait for a token gives its slot back
   first, so nobody sleeps on a slot.
4. Send.
5. Give the slot back, then record the attempt in Postgres. A slow database must
   not hold up the endpoint's next attempt.

## Consequences
- **Waiting jobs poll.** Each check costs one Postgres read, one Redis call and
  BullMQ's own job moves. It only happens to an endpoint that is already
  saturated, and the floor keeps it from spinning, but the cost grows with the
  backlog behind a hung endpoint.
- **A ceiling on throughput.** An endpoint's throughput is about
  `ENDPOINT_MAX_CONCURRENCY` divided by the receiver's response time: a receiver
  that takes 500 ms gets about 10 deliveries a second at the default. The
  setting is global, with no per-endpoint override. Keep it below
  `WORKER_CONCURRENCY` x the number of workers, or one endpoint can still take
  every slot. The load test sets it to 100, because all its events go to one
  endpoint ([LOAD_TEST.md](../LOAD_TEST.md)).
- **No order among waiting jobs.** Whichever job checks when a slot is free gets
  it. (Delivery order was never guaranteed.) Since [ADR
  0015](0015-a-backlog-goes-last.md), jobs turned away more often are looked at
  later, so that a backlog can't delay other work.
- **A reserved rate-limit token can be used late.** A job woken from a
  rate-limit wait already holds its reservation (`rateLimitReservation`), and a
  job put back for a full endpoint keeps it, so it never takes a second token. If
  it then waits a long time for a slot, it sends after the moment its token was
  reserved for. After a long saturation an endpoint with a rate limit can briefly
  get more than its per-second rate.
- **A limit that changes while jobs wait for their rate-limit slot is seen at
  the slot.** A reservation only counts under the rate it was made at, so a job
  that wakes and finds another rate drops it and takes a token at the current
  one: a lowered limit reaches the backlog. A raised or removed limit does not
  hurry a job that is still asleep, so that backlog drains at the old pace, while
  deliveries that arrive afterwards use the new limit at once (PLAN.md 5.6, #90).
- **Redis errors.** If Redis fails while taking the slot, the job fails and
  BullMQ retries it, like a failing token bucket, and nothing is sent. If giving
  the slot back fails, it is only logged: the lease expires by itself.
- **A crash costs a slot for a while, not for good.** A worker that dies
  mid-send leaves its lease behind, and it expires at most
  `DELIVERY_TIMEOUT_MS` + 5s later.
- Telegram endpoints take the same path, so they are limited too.

## Alternatives
- **A counter** (`INCR` when a send starts, `DECR` when it ends): a worker that
  crashes in between never decrements, and the endpoint loses a slot for good. A
  lease expires on its own.
- **A semaphore inside each worker process:** nothing in Redis to go wrong, but
  it isn't cluster-wide. Every worker would allow the full limit, so the real
  limit would be the setting times the number of workers, and it would change
  whenever a worker is added.
- **A queue per tenant:** keeps tenants apart, but needs a queue and a worker
  per tenant, created and removed as tenants come and go. It also does nothing
  for an application's other endpoints when one of its own receivers hangs.
- **A shorter delivery timeout:** a hung receiver still takes every slot, just
  for less time. And the setting is global, so it would also cut off receivers
  that are only slow.
