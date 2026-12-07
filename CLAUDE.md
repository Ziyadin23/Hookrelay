# Hookrelay — conventions for Claude sessions

Open-source webhook delivery service, built as a portfolio project by a 2nd-year
SWE student who must be able to explain every design decision in interviews.

## How to work
- **Teach as you build.** Before each phase, explain the plan and trade-offs in
  plain language. After it, summarize what was built and 2–3 concepts to be able to
  explain.
- Build in phases (see `docs/PLAN.md`) and **stop after each phase for review**.
- Simple, readable code over clever code. Don't over-engineer.
- If something is ambiguous, ask. If you deviate from the spec, say so and why.
- Don't substitute anything in the tech stack without asking: Node 22, TypeScript
  strict, NestJS, PostgreSQL + Prisma, Redis + BullMQ, Jest + Supertest, Docker
  Compose, GitHub Actions, Next.js (dashboard only).
- Keep `docs/PROGRESS.md` current: done, next, open questions.

## Commits
- Small, focused, one logical change each, with a clear imperative message.
- Never commit secrets. Config goes in `.env.example`.
- Run lint, typecheck, and tests before calling a phase done, and show the output.

## Architecture rules (see docs/PLAN.md for the why)
- **Postgres is the source of truth. Redis/BullMQ is only a scheduler.** Delivery
  state lives in the `deliveries` table, and a job is a reminder to check it.
- One BullMQ job = one delivery attempt. Job ID `${deliveryId}_${attemptNumber}`.
- Workers must be idempotent: check `status`/`attemptCount` before acting, and
  record an attempt and update its delivery in one transaction, guarded by the
  `(deliveryId, attemptNumber)` unique constraint.
- Enqueue only **after** the DB transaction commits. The reconciler covers lost
  enqueues.
- Every tenant-scoped query filters by `applicationId`. Another tenant's resource
  returns 404.
- Delivery guarantee is at-least-once. `webhook-id` = event ID, stable across
  retries.

## Code layout
- `src/<feature>/` holds a Nest module with controller, service, and `dto/`.
- Pure logic (signing, retry policy, classification) lives in plain functions with
  no Nest dependencies, so it's trivially unit-testable.
- Unit tests go next to the code (`*.spec.ts`). Integration tests go in `test/`
  (`*.e2e-spec.ts`), run against real Postgres and Redis.
- DB columns are snake_case via `@map`, and TS fields are camelCase.
