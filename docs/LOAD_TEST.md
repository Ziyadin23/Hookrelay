# Load test

Measured on 2026-12-07. Everything ran on one laptop, so the absolute numbers
matter less than the shape: where the bottleneck is and what moved it.

## Setup

| | |
|---|---|
| Machine | AMD Ryzen 7 5800H (8 cores / 16 threads), 16 GB RAM, Fedora, Podman |
| Postgres / Redis | 17-alpine / 7-alpine (AOF on), containers from `docker-compose.yml` |
| Hookrelay | production build (`NODE_ENV=production`), `LOG_LEVEL=warn`, `WORKER_CONCURRENCY=50`, `INGEST_RATE_LIMIT_PER_SECOND=0`, `ENDPOINT_MAX_CONCURRENCY=100` |
| Load | [k6](https://k6.io) 2.4 ([`loadtest/ingest.js`](../loadtest/ingest.js)): `POST /v1/events`, about 150-byte payloads, one endpoint subscribed |
| Receiver | [`loadtest/sink.ts`](../loadtest/sink.ts): answers 200 immediately and records end-to-end latency (now minus the envelope's `timestamp`, i.e. accepted -> delivered) |

`LOG_LEVEL=warn` turns off per-request access logs, so the measurement isn't
dominated by writing log lines to a file.

`ALLOW_PRIVATE_URLS=true` (see "Reproduce") lets the endpoint point at the sink on
`localhost`. Together with `NODE_ENV=production` it makes every API and worker
process log a warning at startup that SSRF protection is off. That is expected
here, because the sink is a private address. Neither the warning nor the guarded
connection of [ADR 0009](adr/0009-ssrf-dns-pinning.md) existed when these numbers
were taken, and with this setting the guarded connection isn't used. Don't copy
the setting to a real deployment.

`INGEST_RATE_LIMIT_PER_SECOND=0` turns off the per-application ingestion limit
(100 events/s by default; it didn't exist when these numbers were taken). The
test sends as one application, so with the limit on it would measure the
limiter: k6 would see 429s above 100 req/s. Export it before starting the API
(`loadtest/cluster.ts` forks its processes from its own environment).

`ENDPOINT_MAX_CONCURRENCY=100` lifts the per-endpoint concurrency limit (5 by
default; it didn't exist either when these numbers were taken). Every event goes
to the one sink endpoint, so with the default only 5 of the 100 worker slots
could be sending at once, and the other jobs would be put back in the queue for
2.5-10 s each. In a quick re-run (400 events/s for 20 s, with a small load
generator standing in for k6) that took the delivery p95 from about 0.5 s to
about 10 s, with 2,400 jobs put back for 8,000 deliveries: the run would have
measured the limit, not the pipeline. For a test like this one, set it at or
above `WORKER_CONCURRENCY` x the number of workers. In production it should stay
below that (see `.env.example`).

## Results

| Scenario | API p50 | API p95 | Throughput | Errors | Delivered/s | End-to-end p50 / p95 |
|---|---|---|---|---|---|---|
| 1 API + 1 worker, 50 users back-to-back (max) | 178 ms | 490 ms | **237 req/s** | 0 | 202 | 42 ms / 4.1 s (backlog grows) |
| 4 API + 2 workers, 100 users back-to-back (max) | 146 ms | 207–242 ms | **551–643 req/s** | 0 | 387–520 | 6–10 s / 9–16 s (backlog grows) |
| **4 API + 2 workers, fixed 400 events/s for 60 s** | **17 ms** | **111 ms** | **399 req/s** | **0** | **400** | **21 ms / 217 ms** (p99 366 ms) |

How to read it:

- **Back-to-back users** (closed model) find the maximum: each simulated user
  sends again the moment it gets a response. At the maximum, latency is mostly
  queueing, and the worker can't quite keep up, so delivery latency grows for as
  long as the test runs.
- **A fixed arrival rate** (open model) is how real traffic behaves: requests keep
  arriving whether or not the server keeps up. At 400 events/s every event was
  delivered within 755 ms, with a p95 of 217 ms from "accepted" to "received".
  k6 dropped 52 of ~24,000 iterations (0.2%) while it allocated more virtual
  users; those requests were never sent, so they aren't server errors.

## What limited it, and what changed

**1. One API process is CPU-bound.** At 237 req/s the API process sat at ~110%
CPU (one JavaScript thread plus GC), Postgres used ~100% of the machine's 1600%,
and Redis ~1%. A CPU profile of the API under load (`node --cpu-prof`) put
Prisma's client and its WebAssembly query compiler at about 28% of busy time,
the largest single cost, followed by Node's HTTP/stream handling and the `pg`
driver. The fix is horizontal: 4 processes gave 2.3–2.7x the throughput. On a
real deployment that means more API containers behind a load balancer. Each one
is stateless.

**2. A hot row serialised the workers.** Scaling from one worker to two made
delivery *slower* (202/s -> 178/s). `pg_stat_activity` showed 19 sessions
waiting on a lock, all on

```sql
UPDATE endpoints SET consecutive_failures = 0 WHERE id = $1
```

Every successful delivery reset the endpoint's failure streak, even when it was
already 0, so every delivery to the same endpoint queued for that one row lock.
Making the update conditional (`... AND consecutive_failures > 0`) means the
common case matches no row and locks nothing. Delivery with two workers went to
387–520/s. A regression test checks that a successful delivery doesn't write the
endpoint row (commit `fbdcfd3`).

## Reproduce

```bash
docker compose up -d && npm run build     # .env needs ADMIN_API_KEY and SECRETS_ENCRYPTION_KEY
export NODE_ENV=production LOG_LEVEL=warn WORKER_CONCURRENCY=50 ALLOW_PRIVATE_URLS=true
export INGEST_RATE_LIMIT_PER_SECOND=0 ENDPOINT_MAX_CONCURRENCY=100
node loadtest/sink.ts &                         # receiver on :4100
API_PROCESSES=4 node loadtest/cluster.ts &      # or: node dist/main.js
node dist/worker.js & node dist/worker.js &

docker run --rm -i --network host -e ADMIN_API_KEY=$ADMIN_API_KEY \
  -e MODE=open -e RATE=400 -e DURATION=60s \
  -v "$PWD/loadtest:/scripts" grafana/k6 run /scripts/ingest.js
curl -s localhost:4100/stats                    # delivery rate + end-to-end latency
```

`MODE=closed VUS=100` finds the maximum instead.

## The connection pool

Whether the 10-connection default pool limits the worker at `WORKER_CONCURRENCY=50`, and
whether it explains a failed run seen once, is in [perf/db-pool.md](perf/db-pool.md): it limited
throughput (the worker now sizes its pool from its concurrency), and no pool size produced errors.

## What wasn't tested

- Several endpoints per event: fan-out multiplies worker load by the number of
  subscribers.
- Slow or failing receivers under load: retries add work, and a receiver that
  answers in 2 s holds a worker slot for 2 s.
- Postgres on separate hardware, connection pooling (PgBouncer), or running for
  hours.
