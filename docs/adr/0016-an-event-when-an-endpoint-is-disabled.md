# 0016: Hookrelay sends an event when it disables an endpoint

**Status:** accepted

## Context
Hookrelay disables an endpoint after five dead letters in a row, or a
`410 Gone`, and told nobody (#158). You found out from the dashboard, and until
then every event for that endpoint was missed. Hookrelay already knows how to
send messages, to a Telegram chat too.

## Decision
When Hookrelay disables an endpoint, it stores an event
`hookrelay.endpoint.disabled` for the same application. From there it is an
ordinary event: signed, retried, in the attempt log. Only a Telegram chat shows
it differently, as sentences instead of JSON.

- **In the transaction that disables the endpoint.** The event and its
  deliveries are written there, and the jobs are added after the commit (a
  transactional outbox). There is no disabled endpoint without its event, and no
  event about something that was rolled back. A job that gets lost after the
  commit is added again by the reconciler.
- **Only for endpoints that name the type** in `eventTypes`. An empty list
  ("all types") does not include it: such a receiver doesn't know the type, may
  answer 4xx, and we would disable it because of our own event. The rule is in
  one file, `src/events/subscription.ts`, for new events and for "replay missed
  events" alike.
- **Only the run that switched the endpoint off sends it.** The update matches
  only an enabled endpoint, so two dead letters at once send one event. A person
  switching an endpoint off sends nothing.
- **No secrets in it.** `destination` is the URL without user info, query and
  fragment, or the Telegram chat ID.
- **The record of the attempt comes first.** By then the request is out, and if
  the transaction fails, it is sent again. So:
  - The disabling and the event are behind a **savepoint**. If storing them
    fails, both are undone and the attempt is still recorded. The endpoint stays
    on until its next dead letter.
  - A savepoint only helps with a statement that fails. A slow one would still
    be running when the transaction's 5 s are over, and the record would be lost
    with it (#180). So each of the five statements behind the savepoint may run
    for 300 ms (`SET LOCAL statement_timeout`). Postgres cancels a slower one,
    and the savepoint handles that like any other failure.
  - The subscribers are locked `FOR KEY SHARE SKIP LOCKED` before their
    deliveries are inserted. None can be deleted in between (that would break
    the foreign key), and one that is being deleted right now is left out
    without waiting for it, so there is nothing to deadlock on.

## Consequences
- Nobody is told unless an endpoint asks. Whoever wants every event *and* this
  one creates a second endpoint for it, for example a Telegram chat.
- A disabled endpoint gets nothing more, so it doesn't get the event about
  itself, and "replay missed events" leaves it out too (ADR 0013). An endpoint
  that fails on this event can be disabled by it, which sends one more event to
  the others; that ends when none are left.
- One event per disabled endpoint, not per dead letter: an outage with 10,000
  waiting deliveries sends one.
- A token in the **path** of a URL, as in Slack's incoming webhooks, stays in
  `destination`.
- A producer can send an event with this type name. It follows the same rule,
  and a receiver can't tell the two apart.
- Attempts that don't disable an endpoint do no extra work.
- Dead letters of one endpoint that end together wait for each other, and each
  tries the disabling again. That wait has no limit of its own, so if storing
  the event stays slow, some can still run out of their 5 s, and their requests
  are sent again. Measured with 30 dead letters, an insert that hangs and 10
  jobs at a time: 2 requests went out twice, and all 30 were recorded in the
  end.

## Alternatives
- **Include it in "all types":** our own event could disable a receiver.
- **One message per dead letter:** floods, at the worst moment.
- **Write it after the commit:** lost if the worker dies in between.
- **No savepoint:** anything wrong with the event would lose the record of the
  attempt, and the request would be sent again and again until the cause is gone.
- **A savepoint around the event only:** the endpoint would be disabled and
  nobody told.
- **Wait for the subscriber's lock instead of skipping it:** the only thing
  that holds it is a delete, and a deleted endpoint gets nothing either way.
- **E-mail, or a notification system of its own:** a second way of sending, with
  its own settings and retries, for one message.
