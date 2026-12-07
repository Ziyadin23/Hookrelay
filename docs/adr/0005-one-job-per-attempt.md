# 0005: One job per attempt, scheduled by our code

**Status:** accepted

## Context
BullMQ can retry a failed job by itself (`attempts` + `backoff`). We also need to
tell receiver failures (record them, follow our schedule, dead-letter) apart from
our own failures (database down: just try again).

## Decision
One BullMQ job = one delivery attempt. After recording an attempt, the worker
decides and enqueues the next one (`${deliveryId}_${n+1}`, with the jittered
delay), after the transaction commits. A receiver failure **completes** the job.
Only our own errors throw, and those use BullMQ's retries (5, exponential).

## Consequences
- The retry schedule, permanent-vs-retryable rules and dead-lettering are plain
  code with unit tests, not queue configuration.
- `nextAttemptAt` in Postgres always says when the next attempt is due (the
  dashboard shows it, and the reconciler relies on it).
- Two retry mechanisms exist, but with clear and separate jobs.
