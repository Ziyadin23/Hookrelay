# Database connection pool: measured (issue #62)

Question: the worker's Prisma client (`@prisma/adapter-pg`) used `pg`'s default pool of
10 connections while `WORKER_CONCURRENCY` can be 50. With more concurrent jobs than
connections, jobs queue for a connection inside the process. An earlier load test had
1,603 of 8,000 API requests fail with Prisma's "Unable to start a transaction", once,
on a shared machine, and it never reproduced. Is the pool a problem?

**Answer.** It is not an error source here, and it is a throughput limit. In every run, at
every pool size tried (down to 3), there were **no** transaction-start errors and no failed
requests. What the pool does decide is how fast the worker delivers: a worker running 50
jobs on 10 connections delivered about **300-340 events/s**; with 50 connections, about
**490-526/s**. So the worker's pool now follows `WORKER_CONCURRENCY` by default, the size is
configurable (`DATABASE_POOL_SIZE`), and the Postgres connection budget is documented
([running.md](../running.md#database-connections)). The 1,603 failures stay unexplained, see the end.

## Setup

| | |
|---|---|
| Machine | 16 threads, 15 GB RAM, Fedora, Podman; **shared with other agents' work** (see the load averages in the table) |
| Postgres / Redis | the shared compose containers (17-alpine, `max_connections = 100`; 7-alpine); my own database `hookrelay_load` and Redis db 7 |
| Hookrelay | production build, `LOG_LEVEL=warn`, `WORKER_CONCURRENCY=50`, `INGEST_RATE_LIMIT_PER_SECOND=0`, `ENDPOINT_MAX_CONCURRENCY=100`, `ALLOW_PRIVATE_URLS=true` (as in [LOAD_TEST.md](../LOAD_TEST.md)) |
| Processes | 2 API processes (`loadtest/cluster.ts`) + 1 worker + the sink (`loadtest/sink.ts`) |
| Load | k6 in a container, **closed model, 50 users back-to-back for 45 s** (`MODE=closed VUS=50`): the maximum, so every connection is wanted at once |
| Watched | API and worker logs for `Unable to start a transaction` / `P2028` / `Transaction API error`; the pool's own `waitingCount` (the sampler patch); `pg_stat_activity` every second, grouped by `application_name` (api, worker), state and wait event; k6's failure rate |

Two API processes and one worker keep the connections inside what the shared server can
spare (a worker at 50 plus two APIs at 10 is 70, of 97 usable). Before every run the
script waits for no Jest, no other k6 and a 1-minute load under 3, and records the load
average at the start and the end of the run.

## Results

Same machine, same data, everything else equal; each configuration at least twice, in
opposite order the second time. Every row except "after" ran the old code with the
sampler patch (`docs/perf/db-pool/pool-sampler.patch`) setting the pool size; "after" is the
final code, where `DATABASE_POOL_SIZE=0` means automatic. The two forced rows ran 30 s, the
others 45 s.

| run | API / worker pool | k6 req/s | API p50 / p95 | failed requests | tx-start errors (API + worker) | delivered/s | delivery p95 | peak pool queue API / worker | peak Postgres connections | load avg (1 min) start -> end |
|---|---|---|---|---|---|---|---|---|---|---|
| before: default pools (10 / 10) #1 | 10 / 10 | 436 | 91 / 197 ms | 0.0 % | 0 | 301 | 16.5 s | 19 / 40 | 36 | 2.30 -> 5.46 |
| before: default pools (10 / 10) #2 | 10 / 10 | 633 | 69 / 148 ms | 0.0 % | 0 | 343 | 27.4 s | 19 / 40 | 37 | 2.78 -> 6.00 |
| worker pool 50 #1 | 10 / 50 | 619 | 73 / 144 ms | 0.0 % | 0 | 489 | 15.5 s | 20 / 0 | 76 | 2.87 -> 7.04 |
| worker pool 50 #2 | 10 / 50 | 629 | 69 / 143 ms | 0.0 % | 0 | 500 | 13.9 s | 19 / 0 | 76 | 2.75 -> 4.53 |
| API pool 25 #1 | 25 / 10 | 664 | 67 / 133 ms | 0.0 % | 0 | 365 | 26.2 s | 4 / 39 | 63 | 2.88 -> 5.20 |
| API pool 25 #2 | 25 / 10 | 656 | 66 / 139 ms | 0.0 % | 0 | 367 | 25.7 s | 4 / 40 | 62 | 2.84 -> 5.74 |
| API pool 3 (forced) #1 | 3 / 10 | 448 | 99 / 217 ms | 0.0 % | 0 | 299 | 15.5 s | 31 / 40 | 22 | 2.95 -> 5.51 |
| worker pool 3 (forced) #1 | 10 / 3 | 670 | 67 / 130 ms | 0.0 % | 0 | 209 | 26.5 s | 18 / 71 | 29 | 2.88 -> 4.98 |
| after: automatic (API 10 / worker 50) #1 | 10 / 50 (auto) | 637 | 72 / 122 ms | 0.0 % | 0 | 526 | 9.4 s | not sampled | 77 | 1.59 -> 4.77 |
| after: automatic (API 10 / worker 50) #2 | 10 / 50 (auto) | 621 | 69 / 139 ms | 0.0 % | 0 | 505 | 11.2 s | not sampled | 77 | 2.78 -> 4.78 |

How to read it:

- **Errors: none.** Not in the API (pool 3, 10, 25), not in the worker (pool 3, 10, 50), and
  k6 saw no failed request. A pool of 3 shared by 25 concurrent requests has a queue of
  about 30 waiting, and it still finishes each wait in a few milliseconds. Prisma gives up
  waiting for a connection for an interactive transaction after `maxWait`, 2 s; the queue is
  nowhere near that, so a pool that is merely too small does not produce the error. It slows
  things down.
- **Worker pool = throughput.** 3 connections: 209 deliveries/s; 10: 301-343; 50: 489-526.
  The pool queue of the worker peaked at 40 (50 jobs minus 10 connections) at the default,
  and at 0 with 50. The "delivery p95" column is dominated by the backlog (this test sends
  faster than one worker can deliver), so it shows the same ordering rather than a real
  latency.
- **API pool: small effect.** 25 per process instead of 10 gave about +5 % requests/s and
  lower latency; 3 per process cost about a third. The default of 10 is fine for the API,
  so it stays 10.
- **The run-to-run noise** is real: "default #1" served 436 req/s, "default #2" 633, with the same
  configuration, on a machine whose load average was 2-7. Read the worker rows (about 300-340
  vs about 490-526) as a clear difference and the API rows as roughly equal.

## What changed because of it

- `DATABASE_POOL_SIZE` (validated whole number 0-500, `.env.example`, compose): the most
  connections one API or worker process holds open. `0` (default) is automatic: **10 for the
  API** (unchanged) and **`max(10, WORKER_CONCURRENCY)` for the worker**, so a worker set to
  50 jobs gets 50 connections without a second setting to forget. At the default
  `WORKER_CONCURRENCY=10` nothing changes.
- `src/prisma/pool-size.ts` is the rule (unit-tested); `test/db-pool.e2e-spec.ts` asks Postgres
  how many different backends 15 concurrent queries really used.
- [running.md, "Database connections"](../running.md#database-connections): the `max_connections` budget.

## Reproduce

```bash
docker compose up -d && npm run build
# my own database and Redis db 7 (never the shared dev/test ones)
export DATABASE_URL=postgresql://hookrelay:hookrelay@localhost:5432/hookrelay_load
npx prisma migrate deploy
# label, API pool, worker pool, repeat, users, seconds  (0 = automatic)
docs/perf/db-pool/run.sh after  0  0 1 50 45
docs/perf/db-pool/run.sh worker50 10 50 1 50 45   # with an explicit size
cat /tmp/db-pool-runs/results.jsonl
```

For numbers on the old code, `git checkout` a commit before `DATABASE_POOL_SIZE`, run
`git apply docs/perf/db-pool/pool-sampler.patch` (it reads `POOL_MAX` and prints one `POOLSTAT`
line a second per process), `npm run build`, and run the same script. The script empties only
`hookrelay_load` and Redis db 7, and stops the sink, API processes, worker and the `k6-load-*`
container it started.

## The 1,603 failed requests

Not reproduced in 10 runs of 30-45 s at 50 users and 2 API processes (up to about 28,000
requests each, 0 failed), at pools from 3 to 50. The mechanism that produces the error exists (a
transaction that cannot get a connection within 2 s), but it takes a stall of more than 2 s
in the database or the process, not a pool that is a little too small. The earlier run was on a
shared machine at the time; the likeliest cause is a stall of that kind (Postgres busy with
someone else's work, or an exhausted `max_connections`, whose error reads differently).
I cannot prove it, and I did not find a code path that would cause it. If it appears again,
the first things to read are the load average, `pg_stat_activity` (wait events), and whether the
processes were holding more connections than `max_connections`.
