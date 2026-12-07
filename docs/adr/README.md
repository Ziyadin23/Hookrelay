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
