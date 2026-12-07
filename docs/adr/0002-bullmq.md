# 0002: BullMQ for the queue

**Status:** accepted

## Context
Delivery needs delayed jobs (retries hours later), many workers pulling
concurrently, and recovery of jobs whose worker crashed mid-job.

## Decision
BullMQ on Redis, through `@nestjs/bullmq`.

## Why
- **Delayed jobs** are built in, and our retry schedule maps directly onto
  `delay`.
- **Stalled-job detection:** a job holds a lock that the worker renews; if the
  worker dies, the lock expires and another worker picks the job up. That's half
  of "safe to crash".
- **Deterministic job IDs** (`${deliveryId}_${attemptNumber}`): enqueuing the same
  attempt twice, from the API and the reconciler, is a no-op.
- **Job schedulers** run the reconciler on one worker per tick, however many
  workers there are.
- `moveToDelayed` + `DelayedError` lets a rate-limited job wait without counting
  as a failure.
- It's mature, widely used with Node, and Redis is cheap to run.

## Consequences
- Redis becomes a dependency. ADR 0001 makes it a *recoverable* one.
- Redis runs with AOF so that queued jobs survive a restart. The reconciler is
  the safety net, not the normal path.

## Alternatives
- **RabbitMQ / SQS:** delays are awkward (RabbitMQ needs a plugin or TTL+DLX
  tricks; SQS caps delays at 15 minutes), and it's more infrastructure to run
  locally.
- **Kafka:** built for ordered logs, not per-message delayed retries.
- **Postgres as the queue:** see ADR 0001.
