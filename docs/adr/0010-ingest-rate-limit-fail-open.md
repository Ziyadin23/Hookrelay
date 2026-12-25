# 0010: The ingestion rate limit fails open

**Status:** accepted

## Context
Without a limit, one application can use up all of the API's capacity. A bug in
a producer's retry loop, or a leaked key, sends events as fast as the API
accepts them, and every other application's `POST /v1/events` slows down (#38).
One API process tops out at about 237 requests a second in the load test
([LOAD_TEST.md](../LOAD_TEST.md)), so there isn't much room to share.

The API runs as several processes, so the count has to live somewhere shared.
Redis is the obvious place. But Redis is also the one component Hookrelay is
built to survive without (ADR 0001): when it is down, `POST /v1/events` still
stores the event and answers 202. The enqueue gives up after 1s, and the
reconciler queues the deliveries later (#9).

## Decision
A **token bucket per application** in Redis, taken by a guard on
`POST /v1/events` after the API-key check (and, since #126, on
`POST /v1/endpoints/:id/test`, which also creates an event). The bucket holds
`INGEST_RATE_LIMIT_PER_SECOND` tokens (default 100) and refills continuously at
that rate, so an idle application can burst one second's worth. `0` turns the
limit off, and a blank value is rejected, so a templating slip can't switch it
off by accident.

Over the limit the API answers **429** with a `Retry-After` header: whole
seconds, rounded up, at least 1. A refusal takes nothing and writes nothing, so a
client hammering an empty bucket can't push its next token further away. The one
exception is a clock step (#95): when Redis's clock steps backwards the bucket's
timestamp is in the future, and a refusal sets it back to now (and writes nothing
else). Otherwise nothing would be written, the bucket would not refill, and the
application would be refused for as long as the step.

The limiter **fails open**. If Redis returns an error, or hasn't answered within
100 ms, the event is accepted without a limit, and a warning is logged at most
once every 10 seconds. The API's Redis client has no offline queue
(`enableOfflineQueue: false`), so while Redis is disconnected the command is
rejected at once instead of waiting for it to come back.

## Why fail open
A limiter protects capacity. It isn't what makes an event correct or safe. If it
failed **closed**, a Redis outage would become an ingestion outage: every
producer would get errors, and producers retry, which adds load exactly when we
are weakest. ADR 0001 exists so that losing Redis costs a delay and not events.
A limiter that refuses events because Redis is down would undo that. Having no
limit for a few minutes is the smaller harm.

The delivery side makes the opposite choice, on purpose. When the endpoint's
token bucket can't be reached, the job fails and BullMQ retries it: a job is a
reminder that can wait. An HTTP request is someone waiting on an answer now.

## Consequences
- While Redis is down there is no ingestion limit, so one application can use up
  the API's capacity until it returns.
- When Redis is slow, a request waits up to 100 ms for it before it goes ahead.
- Every request that reaches the guard takes a token. That includes a repeat with
  the same `Idempotency-Key` (it still costs an auth lookup and a read) and a
  request that validation rejects afterwards (guards run before pipes). It keeps
  the limit simple, and a client that retries in a loop is what it is for.
- A request with a bad key is a 401 and counts against nobody. Reading and
  replaying aren't limited.
- The limit is the same for every application: there is no per-application
  override.
- This bucket never goes into debt, unlike the delivery bucket, which hands out
  reserved slots in line. A job can wait for its slot. A request can't.
- The load test sets `INGEST_RATE_LIMIT_PER_SECOND=0`: it sends everything as one
  application, so with the limit on it would measure the limiter.

## Alternatives
- **Fail closed:** the strictest option, but it makes Redis a hard dependency of
  ingestion (see above).
- **A counter in each API process:** no Redis, so nothing to fail. But the limit
  would multiply by the number of API processes, and change whenever one is added
  or restarted.
- **A fixed window** (`INCR` and `EXPIRE` per second): simpler, but it allows
  twice the limit around the edge between two windows.
- **A limit in a reverse proxy:** a good extra layer, but like the egress proxy
  in ADR 0009 it lives outside this project.
