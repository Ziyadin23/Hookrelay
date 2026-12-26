# 0015: A backlog goes last

**Status:** accepted

## Context
There is one `deliveries` queue, first in, first out. A job that finds its
endpoint full is put back for 2.5 to 10 s ([ADR
0008](0008-endpoint-concurrency-leases.md)) and then stands at the back of the
same queue. A big backlog (a bulk replay, or a receiver that hangs while events
keep coming) is thousands of such jobs, coming back faster than the workers can
look at them. So every new job, of every application, waited behind thousands of
them (#149).

Measured with the worker's defaults, application A replaying 20,000 events to a
receiver that answers in 200 ms, application B sending to its own receiver:

| | before | after |
|---|---|---|
| B's event while A's backlog waits | 8.8 to 12.7 s | 13 to 71 ms |
| the same, with 100,000 replayed | 65 s | 15 to 61 ms |
| B's 10 events at once, to a receiver taking 100 ms | 6 to 31 s | 9 to 10 s |
| A's backlog drains | 24.4/s | 24.3/s |
| 20,000 events arrive at once for a hung receiver: B's event right after | 13.8 s | 14.3 s |
| the same, later | 9 to 13 s | 15 to 44 ms |

Without a backlog nothing changed: 471 deliveries a second before and 475 after
(medians of 8 runs each).

## Decision
Use BullMQ's priorities. Every job has a level, and level 1 is taken first.

- New work is at level 1: new events, retries, "Retry now", the replay of one
  event, what the reconciler adds back. `DeliveryQueue.enqueue` gives it to
  every job that isn't given another.
- A bulk replay (`POST /v1/endpoints/:id/replay`) starts at level 2.
- A job that finds its endpoint full goes one level down before it is put back,
  to 10 at most.
- A job without a level, added before this change, counts as new work, level 1:
  being turned away takes it to 2, like any other.
- A job that waits for its rate limit, or is put back because its record was
  refused or its secret can't be read, keeps the level it has.

This is a multilevel feedback queue: the way an operating system's scheduler
treats a process that keeps using up its time slice.

**Why new work has a level at all.** BullMQ keeps jobs without a priority in a
plain list, ahead of every level, and `job.changePriority` searches that whole
list (`LREM`) for the job it changes, even a running one that isn't in it. The
list would be long exactly when things are already bad: a worker that was down
for ten minutes at 100 events a second leaves 60,000 jobs. Redis does one thing
at a time, so while it searches, ingestion and the limits wait too. With a level
on every job the list stays empty, and a step costs the same however long the
backlog is.

## Consequences
- **A level only decides between jobs that are ready at the same moment.** While
  the workers have time, every job is looked at as soon as it is due, as before.
- **Level 10 can be made to wait.** Its jobs are looked at only when nothing
  newer is ready: new work, and jobs still on their way down (about their first
  minute). While that alone keeps every worker busy, level 10 stands still,
  another application's old backlog too. It takes overload that lasts; it ends
  when the stream slows or workers are added; and nothing is lost, because the
  delivery stays `PENDING` in Postgres and retention keeps its event. We accept
  it: the alternative is that everybody waits, new events too.
- **Within one endpoint** newer events can now pass older ones. Delivery order
  was never promised.
- **The polling stays** (ADR 0008): a big backlog still keeps a worker busy. It
  no longer comes before other people's work.
- **Jobs waiting for a worker are in BullMQ's `prioritized` set,** not in its
  waiting list: `getWaitingCount()` no longer counts them. Adding to and taking
  from the sorted set costs a little more than the list, too little to measure
  in the delivery rate.
- **An old backlog is searched once, at the upgrade.** Jobs added before this
  change have no level and still wait in the plain list, so the first step down
  searches it for each. With 100,000 of them, another application's first event
  took 232 s instead of 87. Anybody with such a backlog can let it drain before
  upgrading, or do nothing: it happens once.
- **During an upgrade** an old worker takes jobs in the same order (that is
  BullMQ's doing) and never changes a level. What an old API adds has no level,
  so it is taken first.

## Alternatives
- **A queue per application:** keeps tenants apart, but needs a queue and a
  worker per tenant, created and removed as tenants come and go, and does nothing
  for an application's other endpoints.
- **Only two levels** (new, and turned away): an application's own turned-away
  jobs would then wait behind another's whole backlog.
- **No polling at all:** park the delivery, and let the end of a send wake the
  next one. The better design for very large backlogs, but it needs its own
  bookkeeping in Redis, and the reconciler would have to know about it.
- **BullMQ Pro's groups** (paid): jobs are taken from each group in turn.
- **No level for new work,** only for replayed and turned-away jobs: nothing
  changes on the common path, but every step then searches the waiting list
  (20,000 arriving at once: another application waited 29 s, not 14).
- **Writing the job's `priority` field ourselves:** avoids the search too, but
  writes into BullMQ's keys, and needs a script: on a job that is already gone, a
  plain `HSET` would leave a hash that the reconciler takes for a job.
