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

## Next
- **Phase 2 — Event ingestion and delivery:** `POST /v1/events` with idempotency
  keys, fan-out in the same transaction, BullMQ worker process, Standard Webhooks
  signing + `verifyWebhook()`, attempt recording, reconciler, mock-receiver
  integration tests, `scripts/demo-receiver.ts`.

## Open questions
- None blocking. See "Notes for review" below.

## Notes for review
- `npm audit` reports 3 high-severity advisories in production dependencies. All
  three come from one ReDoS in `effect`, which Prisma uses only to parse
  `prisma.config.ts`, so user input never reaches it. The other advisories are in
  dev tooling (`minimatch` under Nest CLI and Jest). We'll pick up fixes as Prisma
  and Nest release them.

## Environment notes
- Local containers run on Podman via `podman-compose` (installed with
  `uv tool install podman-compose`). `docker compose` works with the same file.
