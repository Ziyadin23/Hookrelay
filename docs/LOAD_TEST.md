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
export ADMIN_API_KEY=$(grep '^ADMIN_API_KEY=' .env | cut -d= -f2-)   # k6 takes it from this shell
export NODE_ENV=production LOG_LEVEL=warn WORKER_CONCURRENCY=50 ALLOW_PRIVATE_URLS=true
export INGEST_RATE_LIMIT_PER_SECOND=0 ENDPOINT_MAX_CONCURRENCY=100
node loadtest/sink.ts &                         # receiver on :4100
API_PROCESSES=4 node loadtest/cluster.ts &      # or: node dist/main.js
node dist/worker.js & node dist/worker.js &

# :Z lets the container read the folder where SELinux is enforcing, as on Fedora.
docker run --rm -i --network host -e ADMIN_API_KEY=$ADMIN_API_KEY \
  -e MODE=open -e RATE=400 -e DURATION=60s \
  -v "$PWD/loadtest:/scripts:Z" grafana/k6 run /scripts/ingest.js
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

## Before and after Phase 7

Phase 7 added work that every event pays for: endpoint secrets are
[encrypted at rest](adr/0011-encrypt-secrets-at-rest.md), so each delivery
decrypts one, and delivery jobs have
[priority levels](adr/0015-a-backlog-goes-last.md). To check that the hot path
didn't get slower, the commit before Phase 7 (`cc2b705`) and `149af28` were
measured in turns on 2026-12-27. The laptop was on battery with its clock capped
at 3.2 GHz, so this compares the two versions; it sets no record, and these
numbers don't belong next to the table above.

Setup: the processes and settings under "Reproduce" (4 API, 2 workers; Node 26),
Postgres and Redis as in `docker-compose.yml` but with `max_connections=200`,
400 events/s for 30 s after a 10 s warm-up. CPU per event is the CPU time the
Node processes (`/proc/<pid>/stat`) and the two containers (cgroup `cpu.stat`)
used during a run, divided by the events.

| Run, in order | API p95 | Accepted -> delivered p95 | CPU ms per event: API / workers / Redis / Postgres | Total |
|---|---|---|---|---|
| 1, before | 22 ms | 30 ms | 3.89 / 3.76 / 0.75 / 3.58 | 11.97 |
| 2, after | 31 ms | 58 ms | 4.18 / 3.91 / 0.76 / 3.76 | 12.61 |
| 3, after (disturbed) | 151 ms | 260 ms | 4.59 / 4.15 / 0.83 / 4.18 | 13.75 |
| 4, before | 21 ms | 25 ms | 3.87 / 3.74 / 0.75 / 3.60 | 11.96 |
| 5, after | 20 ms | 25 ms | 3.98 / 3.73 / 0.74 / 3.64 | 12.09 |
| 6, before (disturbed) | 523 ms | 773 ms | 4.55 / 3.88 / 0.76 / 4.19 | 13.37 |

No request failed and every accepted event was delivered.

**The noise.** In runs 3 and 6, one of each version, something on the machine got
in the way: latency jumped, k6 could not send every request, and each part used
more CPU for the same work (during run 6 the CPU clock was seen falling to
1.4 GHz). A disturbed run costs 11-12 % more than the others of its version, and
even the two undisturbed runs of the new version differ by 4 %.

**What the CPU numbers say.** An event costs about 12 ms of CPU in all, in
roughly equal thirds for the API, the workers and Postgres; Redis is a small
part. The new version used 3 % more, whether all six runs are averaged or only
the four undisturbed ones. Two runs of one version can differ by more than that,
so it can't be called a difference: a large steady cost would have shown, a few
percent could hide here. Decrypting a secret takes 6-14 µs (timed on its own),
about 0.1 % of an event, and Redis, which holds the priority levels, used
0.75 ms both before and after. The API was higher in both undisturbed runs of
the new version (by 3 % and 8 %) although it runs the same queries as before; a
run on mains power would be the way to settle that (it did:
[after Phase 8](#before-and-after-phase-8)).

**What this does not show.** One laptop, one endpoint, and a receiver that
answers at once, so retries, `Retry-After` and the lowering of a full endpoint's
jobs never ran. Only this one rate, not the maximum throughput. And
`ALLOW_PRIVATE_URLS=true` turns the guarded connection off, so
[how host names are resolved](adr/0012-resolve-host-names-with-c-ares.md) since
then isn't in these numbers; pull request #138 measured that on its own.

## Before and after Phase 8

Phase 8 touched code that every event passes: finding the application for an API key,
choosing the endpoints that get an event, and recording an attempt. None of it should
cost anything in the normal case. A
[replaced key](adr/0006-api-key-hashing.md), for example, is only looked for when no
current key matches. To check that, the same script ran again on 2026-12-28, this time
on mains power (the clock still capped at 3.2 GHz), for three versions: before Phase 7
(`cc2b705`), after it (`149af28`), and after Phase 8 (`3d103bd`). Four runs each, in a
changing order, 400 events/s for 30 s after a 10 s warm-up.

| Version | API p95 | Accepted -> delivered p95 | CPU ms per event: API / workers / Redis / Postgres | Total |
|---|---|---|---|---|
| before Phase 7 | 17-126 ms | 20-93 ms | 3.38 / 3.28 / 0.63 / 3.07 | 10.36 (10.21-10.44) |
| after Phase 7 | 18-29 ms | 22-32 ms | 3.40 / 3.32 / 0.63 / 2.99 | 10.34 (10.10-10.57) |
| after Phase 8 | 17-67 ms | 20-70 ms | 3.35 / 3.29 / 0.63 / 3.04 | 10.32 (9.62-10.73) |

A range is the lowest and the highest of the four runs; the CPU numbers are their
averages.

**There is no difference.** The three totals are within 0.04 ms of each other, while
two runs of one version differ by up to 1.1 ms.

No request failed and every accepted event was delivered. In three runs, one of the
oldest version and two of the newest, something held the machine up for a moment: k6
could not send 17 to 115 of the 12,000 events, and the p95 went up. What the
comparison doesn't show is the same as above.
