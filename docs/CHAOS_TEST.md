# Chaos test

The README says a crash at any point loses no accepted event. The tests in
`test/` check one crash point at a time, at a moment the test picks.
`npm run chaos` kills parts of the service at random while events keep coming,
and then checks that every accepted event arrived.

```bash
npm run chaos                 # a new seed, printed at the start
npm run chaos -- --seed 1     # the same kills again
```

It needs Docker or Podman and takes two to three minutes. It starts and removes
everything it uses; its containers have its process ID in their name. Exit
code: 0 nothing lost, 1 something lost or unfinished, 2 the run itself failed.

## What a run does

1. It starts its own Postgres 17 and Redis 7 containers, with the durability
   settings of `docker-compose.yml` (Postgres as it comes, Redis with an
   append-only file), two API processes, two workers and a receiver.
2. A producer sends **100 events a second for 60 s**, as a careful client does:
   every event has an `Idempotency-Key`, and a request that fails or gets a 5xx
   is sent again with the same key until it is accepted.
3. Meanwhile **a part is killed every few seconds** and started again 0.5 to
   2 s later: an API, a worker, Postgres or Redis. It is SIGKILL, so the part
   gets no chance to finish anything. The parts are dealt like cards, all six in
   a random order, then again, so each dies at least once in a run.
4. The receiver answers **503 to the first try** of about 1 event in 20, and
   takes 50 ms to answer, so a killed worker has requests under way.
5. When the load is over it waits until no delivery is `PENDING`, and compares
   what was accepted with what the receiver got.

The seed decides which part dies when, and which events get a 503. What a kill
interrupts still differs from run to run.

An event counts as **accepted** once an answer (202, or 200 for a resent
request) has named it, and as **delivered** once the receiver has answered 200.
An accepted event that was never delivered is **lost**. A run passes when
nothing is lost and every delivery is `SUCCEEDED`, and the database holds exactly
one event for each request, so resending stored none twice.

## Settings of the run

Everything not listed here is the default.

| Setting | Value | Why |
|---|---|---|
| `RETRY_SCHEDULE` | `1s,2s,4s,8s` | Short waits, so a retry doesn't outlast the run. A delivery gets five attempts and the receiver refuses it once at most, so none runs out. |
| `ENDPOINT_DISABLE_THRESHOLD` | `1000` | Nothing should be dead-lettered. If something is, the endpoint must stay enabled: a disabled one gets no new deliveries, and later events would look lost. |
| `INGEST_RATE_LIMIT_PER_SECOND` | `0` | One application sends everything, and resent requests would go over 100 a second. |
| `ENDPOINT_MAX_CONCURRENCY` | `20` | All events go to one endpoint. At the default of 5 the run would mostly wait for this limit; 20 is every job slot of both workers. |
| `ALLOW_PRIVATE_URLS` | `true` | The receiver is on `127.0.0.1`. |

## Results

Measured on 2026-12-27 on one laptop (Ryzen 7 5800H, Fedora, Podman, Node 26),
running on battery.

| | seed 1 | seed 2 | seed 3 |
|---|---|---|---|
| Kills (API / worker / Postgres / Redis) | 4 / 5 / 3 / 2 | 4 / 5 / 2 / 2 | 5 / 4 / 2 / 2 |
| Accepted | 6000 | 6000 | 6000 |
| Delivered | 6000 | 6000 | 6000 |
| **Lost** | **0** | **0** | **0** |
| **Not `SUCCEEDED`** | **0** | **0** | **0** |
| Delivered more than once | 34 | 28 | 22 |
| Longest, accepted -> delivered | 90.7 s | 86.6 s | 81.9 s |
| Requests that were sent again | 1085 | 1056 | 1214 |
| ...of which the event was already stored | 0 | 1 | 0 |
| Deliveries the reconciler queued again | 503 | 604 | 512 |
| Jobs BullMQ took back from a dead worker | 16 | 19 | 12 |

The same seed gives the same kills, not the same numbers: a second run of seed
1 also lost nothing, with 39 events delivered more than once, 604 deliveries
queued again and 90.8 s at most.

How to read it:

- **Delivered more than once** is at-least-once at work: a worker that dies after
  it sent a request and before it recorded it sends again. A receiver drops the
  copy by `webhook-id` ([receiving webhooks](receiving-webhooks.md#deduplicating)).
- **The longest wait** comes from the reconciler: a delivery that lost its job is
  queued again once it is 60 s overdue, at the next 30 s tick. That is what
  happens to the events accepted while Redis is down.
- **Deliveries the reconciler queued again** are the ones that would have been
  stuck without it, as the next section shows.

## The check can fail

A check that has never failed proves nothing. So the same run was made against a
copy of the build whose reconciler does nothing, with seed 1: **402 events were
lost**, and their deliveries were still `PENDING` with no attempt at the end.
At least 400 of them were accepted while Redis was down: the API logged that it
could not queue their job, and nothing else ever did.

To repeat it, on Linux, after `npm run build`:

```bash
mkdir /tmp/no-reconciler && cp -r dist package.json /tmp/no-reconciler/
ln -s "$PWD/node_modules" /tmp/no-reconciler/
sed -i 's/async reconcile(now = new Date()) {/& return 0;/' \
  /tmp/no-reconciler/dist/delivery/reconciler.js
node loadtest/chaos.ts --seed 1 --app /tmp/no-reconciler
```

## What it does not show

- Killing a container leaves what Postgres and Redis have written in the
  operating system's cache. A power cut or a kernel crash does not, and Redis
  writes its file to disk only once a second.
- No network partition, no full or broken disk, and Redis never loses its data
  (`test/scheduler-recovery.e2e-spec.ts` wipes it).
- One part is killed at a time, so never Postgres and Redis together.
- One endpoint with a receiver that works, no Telegram, no replay, no retention
  job. The producer itself never dies.
- 100 events a second on one machine: it is not a load test
  ([LOAD_TEST.md](LOAD_TEST.md)).
