# 0001: Postgres is the source of truth; Redis is only a scheduler

**Status:** accepted

## Context
A delivery's state (pending, succeeded, failed, attempt count, next attempt time)
has to survive crashes, be queryable by the API and dashboard, and never be lost.
A queue in Redis can lose data (no persistence, a failover, a flushed instance),
and you can't commit to Postgres and enqueue in Redis atomically: the "dual
write" problem.

## Decision
Every delivery's state lives in the `deliveries` table. A BullMQ job holds only
`{deliveryId, attemptNumber}`: a reminder to check Postgres at a certain time.
Jobs are enqueued only **after** the database transaction commits. A
**reconciler** (every 30s) re-enqueues any PENDING delivery more than 60s
overdue. Finished jobs are deleted from Redis right away.

## Consequences
- Wiping Redis loses nothing: the reconciler rebuilds the queue from Postgres.
  The reconciler's own schedule lives only in Redis too, so every worker checks
  for it once a minute and re-creates it if it is gone (`JobSchedulerKeeper`).
- The worker must check Postgres before acting, because a job may be stale or
  duplicated.
- A lost enqueue delays a delivery by up to about 90s instead of losing it.
- Every attempt costs a few database writes. The load test found this is fine
  at hundreds per second, as long as no write hits a shared row
  ([LOAD_TEST.md](../LOAD_TEST.md)).

## Alternatives
- **State in the job (BullMQ attempts/backoff):** less code, but the history lives
  in Redis, the dashboard can't show "next attempt at", and a Redis loss drops
  retries in flight.
- **Postgres-only queue** (`SELECT ... FOR UPDATE SKIP LOCKED`): one less moving
  part and fully transactional, but delayed jobs, polling and stalled-job
  recovery would have to be built by hand.
