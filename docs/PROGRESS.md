# Progress

## Done
- **Phase 0 — Plan** (approved 2026-12-07): see [`PLAN.md`](PLAN.md). Open questions
  resolved with the proposed defaults; additions listed in PLAN §10.
- **Phase 1 — Foundation** (2026-12-07, awaiting review)
  - NestJS 12 (ESM), TypeScript 6 strict, oxlint, Prettier, Jest 30 (ESM mode)
  - `docker-compose.yml`: Postgres 17 (dev + test databases), Redis 7 with AOF
  - Prisma 7 schema with all five tables, plus the initial migration
  - Env validation at boot (`src/config/env.validation.ts`)
  - `/health` (liveness) and `/health/ready` (Postgres + Redis, 2s timeout each)
  - Admin key guard and app API-key guard (SHA-256 hashed keys, constant-time
    admin compare)
  - Applications CRUD + key rotation (admin); endpoints CRUD + secret retrieval
    (app key), with tenant isolation (404 on other tenants' resources), cursor
    pagination, and enable/disable bookkeeping
  - 83 tests: 26 unit, 57 integration against real Postgres and Redis

- **Phase 2 — Event ingestion and delivery** (2026-12-07, awaiting review)
  - `POST /v1/events`: 202 Accepted; `Idempotency-Key` honoured for 24h (200 +
    `Idempotent-Replayed: true`); 256 KB body limit; race-safe through the unique
    constraint
  - Fan-out to enabled, subscribed endpoints in the same transaction as the event;
    jobs enqueued after commit; Redis outages don't lose events
  - `GET /v1/events` (filter + pagination), `GET /v1/events/:id` (per-endpoint
    delivery status), `GET /v1/events/:id/attempts`
  - Worker process (`src/worker.ts`): signed delivery, 10s timeout, no redirects,
    first 1 KB of the response stored; attempts recorded once even with duplicate
    or concurrent jobs
  - Standard Webhooks `sign()` / `verifyWebhook()` with replay protection,
    checked against the official library
  - Reconciler (every 30s) re-enqueues deliveries whose job was lost
  - `scripts/demo-receiver.ts`
  - 177 tests: 74 unit, 103 integration

## Next
- **Phase 3 — Reliability:** retry schedule with full jitter, retryable vs
  permanent rules applied, dead-letter state, replay (all failed + single
  endpoint), endpoint auto-disable, per-endpoint token-bucket rate limiting, plus
  the Phase 3 additions in PLAN §10 (secret rotation, per-endpoint deliveries view,
  SSRF guard).

## Open questions
- None blocking. See "Notes for review" below.

## Notes for review
- `npm audit` reports 3 high-severity advisories in production dependencies. All
  three come from one ReDoS in `effect`, which Prisma uses only to parse
  `prisma.config.ts`, so user input never reaches it. The other advisories are in
  dev tooling (`minimatch` under Nest CLI and Jest). We'll pick up fixes as Prisma
  and Nest release them.

## Environment notes
- GitHub: https://github.com/Ziyadin23/Hookrelay (public).
- Local containers run on Podman via `podman-compose` (installed with
  `uv tool install podman-compose`). `docker compose` works with the same file.
