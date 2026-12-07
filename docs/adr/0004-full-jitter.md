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

## Alternatives
- **No jitter:** synchronised retries, as described above.
- **Equal jitter** (`delay/2 + random(0, delay/2)`): keeps at least half the
  delay, so the total window is more predictable, but spreads load less.
  Reasonable if a minimum wait matters more than smoothing load.
- **Decorrelated jitter:** each delay depends on the previous one. Good for
  open-ended retries, but harder to explain alongside a fixed, documented
  schedule.
