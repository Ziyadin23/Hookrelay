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
- Don't substitute anything in the tech stack without asking: Node 22 (>= 22.19,
  see `engines`), TypeScript strict, NestJS, PostgreSQL + Prisma, Redis + BullMQ,
  Jest + Supertest, Docker Compose, GitHub Actions, Next.js (dashboard only).
- Keep `docs/PROGRESS.md` current: done, next, open questions.

## Commits
- Small, focused, one logical change each, with a clear imperative message.
- Never commit secrets. Config goes in `.env.example`.
- No AI attribution in commits or PRs: no `Co-Authored-By: Claude` trailer, no
  "Generated with Claude Code" line.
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
- Add delivery jobs only through `DeliveryQueue.enqueue`, which gives them their
  priority (ADR 0015). Waiting ones are in BullMQ's `prioritized` set, so
  `getWaitingCount()` doesn't count them.
- Endpoint secrets and bot tokens are encrypted (ADR 0011): write them with
  `SecretCipher.encrypt(value, applicationId)` and read them with `decrypt`, never
  straight from the column.
- Look up customers' host names only through `createDnsResolver()` (ADR 0012),
  never `dns.lookup`: libuv runs only two of those at a time. Tests play the name
  server with `test/helpers/fake-dns-server.ts`.
- Every tenant-scoped query filters by `applicationId`. Another tenant's resource
  returns 404.
- Delivery guarantee is at-least-once. `webhook-id` = event ID, stable across
  retries.

## Commands
- `podman compose up -d` (or `docker compose`): Postgres 17 + Redis 7. Creates
  `hookrelay` (dev) and `hookrelay_test` (tests) databases.
- A git worktree needs its own test database, Redis db and fake-Telegram port:
  `npm run setup:worktree` writes them to `.env.test`, which Jest loads (so
  `npm test` and `npm run check` use them). Orca runs it for new worktrees
  (`orca.yaml`); in a worktree that already exists, run it once. Without it, tests
  there share the main checkout's database and Redis db.
- `npm run start:dev` (API) and `npm run start:worker:dev` (worker) are two
  separate processes. `npm run demo:receiver` (with `WEBHOOK_SECRET`) is a local
  receiver.
- `npm test` runs all tests (Jest, ESM mode, `--runInBand`); also `npm run test:unit`
  and `npm run test:e2e`. Integration tests need the compose stack.
- Run one file with `npm test -- <file>`, not `npm run test:e2e -- <file>`: Jest's
  `--selectProjects` takes the path as a second project name, so the file filter
  is ignored and the whole project runs.
- After rebasing onto a change to `package.json` or the lockfile (a new
  dependency, say), run `npm ci`. It also regenerates the Prisma client.
- `npm run check` (CI's main job: format check, lint, typecheck, build, tests;
  needs the compose stack) must pass before committing, and for dashboard
  changes `npm run check:dashboard` too (after `npm ci` in `dashboard/`). A hook
  in `.claude/` formats what Claude's Edit and Write tools change; other agents,
  and edits made through the shell, still need `npm run format`.
- After editing `prisma/schema.prisma`: `npm run db:migrate -- --name <change>`,
  then `npm run db:generate`. Prisma 7's `migrate dev` does **not** regenerate the
  client.

- `podman compose --profile app up -d --build` runs the whole stack in containers.
  `compose down` also stops postgres/redis (data stays in the volume).
- `docker compose -f docker-compose.demo.yml up --build` runs the demo, with its own
  data and keys.
- After changing a route, a DTO or a response: `npm run openapi`, and commit
  `docs/openapi.json` (CI fails while it is stale). A new route also needs a response
  class (`*.response.ts`) and a call in `test/openapi.e2e-spec.ts`.
- Don't run Prettier on `docs/*.md` or `dashboard/app/globals.css`: `npm run format`
  doesn't cover them, and it rewrites unrelated lines.

- `dashboard/` is a separate Next.js 16 package (own package.json and
  lockfile): `npm run lint|test|build|typecheck` inside it. Route params are
  Promises. Mutations are Server Actions in `app/actions.ts`. The API key is
  only read in `lib/api.ts` (`server-only`).
- The dashboard's login is checked in `lib/api.ts`, so a new page or action needs
  nothing else. `redirect()` works by throwing: a `catch` around an API call must let
  it through.
- Dashboard pages must work without JavaScript: no `loading.tsx` (it sends the page
  in a hidden block), links through `PageLink`, colours as variables in `globals.css`
  (tests check the last two).
- Screenshots: Orca's embedded browser may not paint when its window is hidden,
  so use `google-chrome --headless=new --screenshot=...` instead of bringing the
  window forward.

- Load test: see `docs/LOAD_TEST.md` (k6 via `podman run grafana/k6`,
  `loadtest/sink.ts`, `loadtest/cluster.ts`). Avoid unconditional writes to
  shared rows (endpoints, applications) in the delivery hot path.

## Toolchain gotchas
- **ESM everywhere** (NestJS 12 is ESM-only). Relative imports must end in `.js`,
  even from `.ts` files.
- **TypeScript 6.0, not 7**: Nest CLI 12 and ts-jest require TS < 7.
- **Prisma 7**: the client is generated into `src/generated/prisma` (gitignored).
  Import from `../generated/prisma/client.js`. The DB URL lives in
  `prisma.config.ts`, not the schema. The connection goes through
  `@prisma/adapter-pg`.
- **Jest in ESM mode**: `jest.mock()` doesn't work. Override Nest providers
  instead (`createTestApp(b => b.overrideProvider(...))`).
- Inject config as `ConfigService<EnvironmentVariables, true>` in constructors,
  not as a type alias. DI reads the runtime type, and aliases from other files
  become `Object` when compiling one file at a time.
- Errors from Node built-ins and from undici (the HTTP client behind our `fetch`)
  aren't `instanceof Error` inside Jest's sandbox, and undici turns an
  `AggregateError` into a plain `Error` there. Read properties (`code`, `cause`,
  `errors`) instead, and build the `AggregateError` by hand when a test needs
  one (see `src/delivery/http-sender.spec.ts`).
- **Prisma 7 errors:** the Postgres SQLSTATE is at
  `meta.driverAdapterError.cause.originalCode`, whatever Prisma's own `code`
  says (P2010, P2039, ...). Use the helpers in `src/common/prisma-errors.ts`
  (`postgresSqlState`, `isDataException`, and `isForeignKeyViolation`, which takes
  the constraint name) and `isDbTimeoutError` in `src/delivery/db-timeout.ts`.
  Never parse the message.
- **Free-form JSON must not go through the global `ValidationPipe`**: it drops
  keys such as `constructor` and `toString` from the body. Read it with a custom
  parameter decorator, like `@EventBody()` (`src/events/event-body.ts`), and
  validate only the fields you own.
- Path IDs (`:id`) use `ResourceIdPipe` (`src/common/resource-id.pipe.ts`): an ID
  that can't be one of ours is a 404 without a query. Don't pass raw path
  strings to Prisma, since Postgres refuses some (a NUL) and that would be a 500.
- In suites with a worker, reset with `resetDatabase(prisma, worker)`. It
  pauses the worker, drains the queue, then truncates; a plain TRUNCATE can
  deadlock with an in-flight job.
- `testTimeout` lives at the top level of `jest.config.js`; Jest ignores it per
  project.
- Integration tests that need delivery boot the real worker in-process
  (`createTestWorker()`), point endpoints at `MockReceiver`, and poll with
  `waitFor()`. Never use a fixed sleep.
- In tests, use 400 for "any permanent failure": a 410 disables the endpoint.
- Prisma, Postgres and BullMQ live until `onApplicationShutdown`. Anything that
  must finish on shutdown runs earlier (BullMQ workers close in
  `onModuleDestroy`).
- The runtime Docker images install with `--omit=dev --omit=optional --omit=peer`.
  The prisma CLI is also an optional peer of @prisma/client, so `--omit=dev`
  alone keeps it.
- Use structured logs: `this.logger.log({ deliveryId, ... }, 'message')`.
- Lint is oxlint (`.oxlintrc.json`), with `no-floating-promises` and
  `no-explicit-any` as errors.

## Code layout
- `src/<feature>/` holds a Nest module with controller, service, and `dto/`.
- Pure logic (signing, retry policy, classification) lives in plain functions with
  no Nest dependencies, so it's trivially unit-testable.
- Unit tests go next to the code (`*.spec.ts`). Integration tests go in `test/`
  (`*.e2e-spec.ts`), run against real Postgres and Redis.
- DB columns are snake_case via `@map`, and TS fields are camelCase.
- Services return explicit `select` shapes (`applicationSelect`,
  `endpointSelect`), so key hashes and secrets never leak into responses by
  accident.
- PATCH DTOs use `@OptionalNotNull()` for non-nullable fields and `@IsOptional()`
  only where `null` means "clear it".
- Pagination is keyset-based, with an opaque cursor: `pageArgs(query, where)` +
  `toPage(rows, limit)` from `src/common/pagination.ts`. `where` is the list's
  whole filter, **tenant scope (`applicationId`) included**: the cursor's
  condition is merged into it, and a second `where` key in the `findMany` call
  would silently replace one of the two.
