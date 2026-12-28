# Known limitations

For anyone who is deciding whether to use Hookrelay: what it does not do.

- **Secrets at rest** are encrypted with a key from the environment, not a KMS. That
  protects a copy of the database, not a process that has the key or someone who can
  write to the database, and event payloads are not encrypted
  ([Encryption at rest](running.md#encryption-at-rest)).
- **No ordering** between events ([Guarantees](delivery.md#guarantees)).
- **A token in a URL's path is repeated** in the event about a disabled endpoint
  ([what it contains](api.md#when-hookrelay-disables-an-endpoint)): only the user
  info, query and fragment of the URL are left out.
- **Large integers lose precision.** The API reads the body with `JSON.parse`, so
  an integer beyond 2^53 can be rounded to the nearest number a JavaScript double
  holds before we store it: `12345678901234567890` is delivered as
  `12345678901234567000`. Send such values as strings.
- **Per-endpoint throughput is capped.** At most `ENDPOINT_MAX_CONCURRENCY`
  requests to one endpoint are in flight at once, so its throughput is about that
  number divided by the receiver's response time: a receiver that takes 500 ms
  gets about 10 deliveries a second at the default of 5. The setting is global
  (there is no per-endpoint override), and jobs waiting for a free slot check
  again by polling; those turned away most often are taken last. Under overload
  that lasts, jobs at the lowest priority level can wait while newer work keeps
  the workers busy ([ADR 0015](adr/0015-a-backlog-goes-last.md)).
- **A rate limit that changes while deliveries wait.** A delivery that cannot go
  yet reserves a slot in the endpoint's limit and sleeps until it, so a backlog
  costs nothing while it waits. New deliveries use the new limit at once. A
  lowered limit reaches the backlog too: at its slot each waiting delivery takes
  a token at the new rate. A raised or removed limit does not hurry it: the
  deliveries already waiting stay asleep until their reserved slots, so that
  backlog drains at the old pace. Disabling the endpoint is the same: its waiting
  deliveries are dead-lettered as their slots come, not at once.
- **A big replay delays new events for a rate-limited endpoint.** The replayed
  deliveries that wait for the limit hold its next slots, so new events and test
  events for the same endpoint come after the whole replayed backlog: at 1 per
  second, 3,600 replayed events take an hour. Other endpoints are not affected.
- **`Retry-After` holds back one delivery, not the endpoint.** Only the delivery
  that was told to wait waits: others to the same endpoint still go out when they
  are due, are told the same, and use up an attempt doing it. A
  `rateLimitPerSecond` slows the whole endpoint, but only down to 1 a second,
  which is still more than Telegram allows a bot in a group (about 20 a minute).
- **Retry now can't help with a secret that can't be decrypted.** `retry` on a
  delivery that is waiting for its next attempt answers 202, but nothing goes out
  until the right key is back or the secret or bot token is replaced
  ([Backing up the key](running.md#backing-up-the-key)).
- **Statistics can answer 503 because of others.** The limit of 3 computations at
  once is per API process, not per application, so one application's requests can
  make another's answer 503. With millions of deliveries, the first requests after
  a database restart can answer 503 too: nothing is cached yet.
- **Deleting a long history takes a while:** the request answers only when
  everything is gone, about a minute for an application with a million events on
  a laptop ([Deleting](api.md#deleting-an-endpoint-or-an-application)).
- **The dashboard's login is one shared password:** no user accounts and no audit
  trail. A stolen session cookie works until it expires (12 h) or the password
  changes, and someone flooding it with wrong passwords can keep you from logging
  in until they stop ([ADR 0014](adr/0014-dashboard-login.md)).
- Postgres `jsonb` doesn't keep object key order, so payload keys may be
  reordered. Signatures are unaffected: we sign the exact bytes we send.
- Two replay requests for the same event at the same moment can create one extra
  delivery, and so can one while the endpoint's missed events are being replayed
  (receivers dedupe it).
