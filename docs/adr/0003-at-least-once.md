# 0003: At-least-once delivery, not exactly-once

**Status:** accepted

## Context
Over a network you can't get "exactly once" between two systems that don't
share a transaction. Hookrelay sends an HTTP request and then records that it
did. A crash can happen *after* the receiver processed the request but *before*
we recorded it. In that gap we can't know whether it arrived.

## Decision
When unsure, **send again**. Every delivery is retried until we have *recorded*
a 2xx or reached a final state. Receivers deduplicate on the `webhook-id`
header, which is the event ID and stays the same on every retry and replay.

## How we keep duplicates rare
- An attempt is recorded in one transaction guarded by a unique constraint on
  `(deliveryId, attemptNumber)`, plus an optimistic check on `attemptCount`, so
  duplicate *jobs* can't produce duplicate *records* or extra scheduled retries.
- The only remaining duplicates are the unavoidable ones: a crash between
  sending and recording, and a record that Postgres refuses after the send. The
  second is paced, not endless: the job waits 5 seconds, doubling up to 10
  minutes, before it sends again ([ADR 0005](0005-one-job-per-attempt.md)).

## Consequences
- Receivers must be idempotent.
  [Receiving webhooks](../receiving-webhooks.md#deduplicating) and
  `scripts/demo-receiver.ts` show how (store processed IDs, ideally in the same
  transaction as the work).
- Choosing "might lose" instead (at-most-once) would be simpler but unacceptable
  for webhooks like `invoice.paid`.

## Why not exactly-once?
It would need the receiver to take part in our transaction (two-phase commit),
which no HTTP endpoint does. Systems that advertise exactly-once deliver
at-least-once and deduplicate at the receiving end. That's what we ask
receivers to do.
