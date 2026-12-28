# Architecture decision records

Short records of the decisions that shape Hookrelay: what was decided, why, and
what it costs.

| # | Decision |
|---|---|
| [0001](0001-postgres-source-of-truth.md) | Postgres is the source of truth; Redis is only a scheduler |
| [0002](0002-bullmq.md) | BullMQ for the queue |
| [0003](0003-at-least-once.md) | At-least-once delivery, not exactly-once |
| [0004](0004-full-jitter.md) | Retries use full jitter |
| [0005](0005-one-job-per-attempt.md) | One job per attempt, scheduled by our code |
| [0006](0006-api-key-hashing.md) | API keys hashed with SHA-256, not bcrypt |
| [0007](0007-cursor-pagination.md) | Cursor pagination |
| [0008](0008-endpoint-concurrency-leases.md) | Limit in-flight attempts per endpoint with leases in Redis |
| [0009](0009-ssrf-dns-pinning.md) | Connect to the address the SSRF guard checked (DNS pinning) |
| [0010](0010-ingest-rate-limit-fail-open.md) | The ingestion rate limit fails open |
| [0011](0011-encrypt-secrets-at-rest.md) | Signing secrets and bot tokens are encrypted at rest |
| [0012](0012-resolve-host-names-with-c-ares.md) | Resolve customers' host names with c-ares, so a silent name server can't stall other lookups |
| [0013](0013-replay-missed-in-bounded-calls.md) | Replay what an endpoint missed in bounded calls, with a cursor |
| [0014](0014-dashboard-login.md) | One password and a stateless cookie for the dashboard |
| [0015](0015-a-backlog-goes-last.md) | A backlog goes last: BullMQ priorities for work that was turned away or replayed |
| [0016](0016-an-event-when-an-endpoint-is-disabled.md) | Hookrelay sends an event when it disables an endpoint, to the endpoints that ask for it |
| [0017](0017-a-dump-a-day.md) | A dump of the database every day, not WAL archiving |
