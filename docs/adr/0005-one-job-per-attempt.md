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
Only our own errors throw, and those use BullMQ's retries (5, exponential),
with one exception: an attempt whose request went out but could not be recorded.

### The exception: sent, but not recorded (#82)
BullMQ's retry runs the job again, and a run starts by sending. That is harmless
for a failure before the send (a Redis error, a read of Postgres): the retry
only repeats that. After the send, every retry sends again. Five tries were five
webhooks, then `removeOnFail` dropped the job, and the reconciler, which only
looks for "PENDING, overdue, no job", added it back: five more every 30 seconds,
for as long as Postgres refused the record, with nothing in the log.

So when Postgres refuses the record transaction after the send
(`RecordFailedError`), the job does not fail. The processor logs an error and
puts the job back in the queue, as it does for a rate limit (`moveToDelayed` and
`DelayedError`). It waits 5 seconds, doubling each time up to 10 minutes, with
jitter (half to all of it), then runs again and sends again. The wait is neither
a delivery attempt nor a BullMQ retry, so the 5 retries stay whole for failures
before the send.

- **The waiting job is the clock, not the reconcile tick.** It is still in Redis,
  so the reconciler leaves the delivery alone. Nothing here writes to Postgres,
  so it holds when Postgres is what is refusing. If Postgres is down altogether
  nothing is sent at all, because a run starts by reading the delivery.
- **At-least-once pays for it:** the receiver gets the same event, with the same
  `webhook-id`, once per wait while the refusal lasts: after 2.5 to 5s, then 5 to
  10s, and so on, until it settles at one every 5 to 10 minutes. (If the refused
  transaction had in fact committed, the next run finds the attempt recorded and
  sends nothing.)
- **Not recorded as a failed attempt.** That is another write to the database
  that just refused one, so it fails in exactly the case that matters. And the
  receiver did not fail: charging our outage to the delivery's attempts (and, on
  the last, to the endpoint's failure streak, which auto-disables it) would
  punish the customer.
- **Not bounded in number,** only in rate: without Postgres there is nowhere to
  count. Each wait logs an error, so someone sees it.

## Consequences
- The retry schedule, permanent-vs-retryable rules and dead-lettering are plain
  code with unit tests, not queue configuration.
- `nextAttemptAt` in Postgres always says when the next attempt is due (the
  dashboard shows it, and the reconciler relies on it).
- Two retry mechanisms exist, but with clear and separate jobs.
