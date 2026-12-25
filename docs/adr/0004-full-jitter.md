# 0004: Retries use full jitter

**Status:** accepted

## Context
The schedule is 5s, 5m, 30m, 2h, 5h, 10h (configurable with `RETRY_SCHEDULE`).
When a receiver has a 10-minute outage, thousands of deliveries fail at nearly
the same moment. With fixed delays they all retry at the same moment too and
knock the receiver over again as it recovers: a **thundering herd**.

## Decision
**Full jitter:** wait `random(0, scheduledDelay)` before each retry.

## Consequences
- Retries after an outage spread evenly over the whole window instead of
  arriving as one spike.
- The **average** wait is half the schedule: across 7 attempts, about 8.7h in
  expectation instead of 17.5h. A retry can also fire almost immediately.
- Tests can't assert exact times, only ranges. `nextRetryDelayMs` takes an
  injectable random function for unit tests.

## When the receiver names a time (#129)
A retryable answer can carry `Retry-After` (Telegram: `retry_after` in the
body). The next attempt waits for that **plus** the jittered delay, not for the
longer of the two. With the longer, every delivery told "60 seconds" would come
back at the same instant, which is the herd this decision is about; with the sum
none comes back early and they are still spread out. What the receiver asks for
is capped at 24 hours, so it can't park a delivery for a year. Two limits:

- The spread is only as wide as that attempt's scheduled delay: 5 seconds after
  the first attempt.
- Only the delivery that was told waits. Others to the same endpoint still go
  out, are told the same and use up an attempt. Holding back a whole endpoint
  would need shared state in Redis; `rateLimitPerSecond` slows one down, but
  only to 1 a second.

## Alternatives
- **No jitter:** synchronised retries, as described above.
- **Equal jitter** (`delay/2 + random(0, delay/2)`): keeps at least half the
  delay, so the total window is more predictable, but spreads load less.
  Reasonable if a minimum wait matters more than smoothing load.
- **Decorrelated jitter:** each delay depends on the previous one. Good for
  open-ended retries, but harder to explain alongside a fixed, documented
  schedule.
