# Hookrelay

[![CI](https://github.com/Ziyadin23/Hookrelay/actions/workflows/ci.yml/badge.svg)](https://github.com/Ziyadin23/Hookrelay/actions/workflows/ci.yml)

An open-source **webhook delivery service**. Your app has to tell other systems
that something happened, and those systems are sometimes slow, down or gone. You
send Hookrelay each event once: it stores it, answers right away, sends it,
signed, to every subscribed endpoint (an HTTP URL or a Telegram chat), retries
what fails, and keeps what didn't get through, so you can send it again.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img src="docs/images/overview-light.png" alt="The dashboard's overview: 1 endpoint needs your attention. It was disabled after 5 failed deliveries in a row and has 6 dead letters. In the last 24 hours: 144 deliveries made, 6 failed, none waiting.">
</picture>

**Stack:** Node.js 22.19+ · TypeScript (strict) · NestJS 12 · PostgreSQL 17 +
Prisma 7 · Redis 7 + BullMQ · Jest + Supertest · Docker · GitHub Actions ·
Next.js 16

## Try it

With Docker or Podman, and nothing to configure:

```bash
git clone https://github.com/Ziyadin23/Hookrelay.git && cd Hookrelay
docker compose -f docker-compose.demo.yml up --build     # or: podman compose ...
```

Then open <http://localhost:3001>. A `demo` service plays your app and three
receivers: one healthy, one flaky, and one that is down for the first two
minutes. It sends an event every few seconds. About three minutes after it has
started:

1. The first page, the **overview**, says *1 endpoint needs your attention* (the
   picture at the top). Hookrelay has disabled the endpoint that was down, and
   keeps its failed deliveries as dead letters.
2. Under **Events**, open an `order.shipped` event or two. The flaky receiver
   refuses every second event twice: such an event shows 503, 503, then 200.

   <img src="docs/images/event-retries.png" alt="An event's two deliveries and their attempt history: the healthy receiver answered 200 at once; the flaky one answered 503, 503, then 200.">

3. Click the disabled endpoint on the overview. Press **Enable**, then open
   **Replay missed events** and press the button. The receiver gets what it
   missed, and the overview now says *Everything from the last 24 hours was
   delivered*. (For a few seconds at a time it can say instead that a delivery
   to the flaky receiver will be tried again.)

The API is on <http://localhost:3000>, with its docs at `/docs`. The demo has
data and demo-only keys of its own, apart from your development setup, and only
your machine can reach it. `docker compose -f docker-compose.demo.yml down -v`
removes it. If port 3000 or 3001 is taken, set `DEMO_API_PORT` or
`DEMO_DASHBOARD_PORT`.

## What it does

- Delivers **at least once**, also after a crash of the API, the worker or Redis ([guarantees](docs/delivery.md#guarantees))
- **Signs** every HTTP request in the Standard Webhooks format ([receiving webhooks](docs/receiving-webhooks.md))
- **Retries** with random delays, and permanent errors stop at once ([retries](docs/delivery.md#retries-and-failures))
- Keeps dead letters, disables an endpoint that keeps failing ([and can tell you](docs/delivery.md#being-told-that-an-endpoint-was-disabled)), and **replays** ([replaying](docs/delivery.md#replaying-what-an-endpoint-missed))
- **Limits** rate and concurrency per endpoint, and ingestion per application ([limits](docs/api.md#limits))
- **Blocks** requests to private addresses (SSRF) and encrypts stored secrets ([endpoint URLs](docs/api.md#endpoint-urls), [encryption](docs/running.md#encryption-at-rest))
- Sends to **HTTP URLs and Telegram chats**, and rotates signing secrets and API keys with an overlap ([API](docs/api.md))
- Has a **dashboard**, OpenAPI docs, statistics, JSON logs with request IDs and Docker images ([running it](docs/running.md))
- Runs on **a server of your own** with one compose file, HTTPS and a daily backup, and CI restores such a backup on every change ([put it on a server](docs/deploy.md))

## How it works

```mermaid
flowchart TB
    Producer[Your app] -->|"POST /v1/events"| API

    subgraph Hookrelay
        API["API<br/>(NestJS, stateless)"]
        PG[("PostgreSQL<br/>source of truth")]
        R[("Redis<br/>BullMQ: when to try")]
        W["Worker(s)<br/>one job = one attempt"]
        Rec["Reconciler<br/>every 30s"]
        D["Dashboard<br/>(Next.js)"]
    end

    API -->|"1 · one transaction:<br/>event + a delivery per subscribed endpoint"| PG
    API -->|"2 · after commit:<br/>enqueue attempt 1"| R
    R --> W
    PG <-->|"3 · is it still due?<br/>4 · record attempt + next state"| W
    W -->|"5 · after commit:<br/>enqueue next attempt (with jitter)"| R
    Rec -->|"re-enqueue overdue PENDING deliveries"| R
    Rec --> PG
    W -->|"signed POST · 10s timeout"| Receiver[Customer endpoint]
    W -->|"sendMessage"| Telegram[Telegram chat]
    D -->|"server-side, API key never in browser"| API
```

The key idea: **Postgres holds every delivery's state; a Redis job is only a
reminder** to look at delivery X. So a lost job is found by the reconciler, a
duplicate job sees in Postgres that its attempt was already recorded, and a
crash at any point loses no accepted event
([ADR 0001](docs/adr/0001-postgres-source-of-truth.md)). The API and the worker
are two processes built from one codebase, so a slow receiver doesn't hold up
ingestion, and each scales on its own.

<details>
<summary>What happens if something crashes?</summary>

| Crash point | Result |
|---|---|
| API dies after commit, before enqueue | Event is safe; reconciler enqueues it within ~90s |
| Redis loses its data | Each worker re-creates the reconciler's schedule (and the cleanup's) within about a minute; the reconciler then rebuilds the queue from PENDING deliveries |
| Worker dies before sending | BullMQ sees the job's lock expire; another worker runs it |
| Worker dies after sending, before recording | Job reruns and **sends again** (at-least-once); attempt recorded once |
| Postgres refuses the record after sending | The worker logs an error and puts the job back in the queue to wait (5s, doubling up to 10 min), then **sends again**; it does not retry at once and the reconciler leaves it alone |
| Worker dies holding an endpoint's concurrency slot | The slot is a lease: it expires on its own `DELIVERY_TIMEOUT_MS` + 5s after it was taken, so the endpoint isn't blocked for good |
| Two workers run the same attempt | Unique constraint + optimistic lock: one records it, the other rolls back |

</details>

## Decisions worth talking about

**Why does Postgres hold the state, and not the queue?**
A queue in Redis can lose data, and Postgres and Redis can't be written in one
atomic step. So each delivery's state is a row in Postgres, a job only says "look
at delivery X", and Redis can be wiped without losing a delivery
([ADR 0001](docs/adr/0001-postgres-source-of-truth.md)).

**Why at-least-once, and not exactly-once?**
If a worker dies after it sent a request and before it recorded that, nobody
knows whether it arrived, so it is sent again. Exactly-once would need the
receiver inside our transaction. Instead every attempt of an event has the same
`webhook-id`, so the receiver can drop a copy
([ADR 0003](docs/adr/0003-at-least-once.md)).

**Why are the retry delays random?**
After an outage, many deliveries have failed at about the same moment. With fixed
delays they would all come back together and knock the receiver over again. So
each wait is random, between 0 and the scheduled delay; the price is that the
average wait is half the schedule ([ADR 0004](docs/adr/0004-full-jitter.md)).

**What stops one slow receiver from holding up all the others?**
Two things. At most 5 requests (by default) to one endpoint are in flight at
once, across all workers. In a test with a receiver that never answers, an event
for another receiver took 3,955 ms before this and about 40 ms after
([ADR 0008](docs/adr/0008-endpoint-concurrency-leases.md)). And a backlog goes
last: a job that finds its endpoint full, or comes from a bulk replay, is put
behind new work. With 20,000 replayed events waiting, another application's event
took about 10 s before this and under 100 ms after. This only changes the order,
so under overload that lasts, the lowest level can wait
([ADR 0015](docs/adr/0015-a-backlog-goes-last.md)).

**How do you keep an endpoint URL away from your internal network?**
Checking a host name and then connecting is not enough: its DNS server can give a
public address for the check and `127.0.0.1` for the connection (DNS rebinding).
So the check runs inside the connection's own lookup, and the socket gets only
addresses that passed it ([ADR 0009](docs/adr/0009-ssrf-dns-pinning.md)).

**Why are signing secrets encrypted, but API keys hashed?**
An API key only has to be compared, and it is 32 random bytes, so a fast SHA-256
hash is safe and finds the application with one indexed query. A signing secret is
needed in full to sign, so it is encrypted (AES-256-GCM) with a key that isn't in
the database ([ADR 0006](docs/adr/0006-api-key-hashing.md),
[ADR 0011](docs/adr/0011-encrypt-secrets-at-rest.md)).

All the decisions: [decision records](docs/adr/README.md). The full plan and every
deviation from it: [`docs/PLAN.md`](docs/PLAN.md).

## Numbers

Measured on 2026-12-07 on one laptop (Ryzen 7 5800H) with 4 API processes and 2
workers, at a fixed **400 events/s for 60 s**: API p95 **111 ms**, zero errors,
delivery keeping pace, and **p95 217 ms from "accepted" to "received"**. One API
process maxes out at ~237 req/s (CPU-bound; about 28% of that is Prisma), and the
API scales horizontally. The load test also found and fixed a hot-row lock that
serialised workers. Details, method and reproduction:
[`docs/LOAD_TEST.md`](docs/LOAD_TEST.md).

A chaos test sends 100 events/s for a minute while it kills an API process, a
worker, Postgres or Redis every few seconds. In three runs all 6,000 accepted
events arrived, none later than 91 s, and a few dozen of them twice. Against a
build whose reconciler does nothing, the same run lost 402:
[`docs/CHAOS_TEST.md`](docs/CHAOS_TEST.md).

## Run it yourself

You need Node 22.19 or newer and Docker (or Podman).

```bash
git clone https://github.com/Ziyadin23/Hookrelay.git && cd Hookrelay   # if you haven't yet
# each of these two lines prints a key
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"  # ADMIN_API_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"     # SECRETS_ENCRYPTION_KEY
cp .env.example .env              # then paste the two keys into .env
docker compose up -d              # Postgres + Redis
npm install                       # also generates the Prisma client
npx prisma migrate deploy
npm run start:dev                 # API on :3000, docs at http://localhost:3000/docs
npm run start:worker:dev          # in a second terminal: the worker
```

Then [send your first event](docs/api.md#a-first-event). To run all of it in
containers, with the dashboard, and what to set for production:
[Running Hookrelay](docs/running.md). On a server of your own, with HTTPS:
[Put it on a server](docs/deploy.md).

## Documentation

| If you want to | Read |
|---|---|
| send events and manage endpoints | [Using the API](docs/api.md), or `/docs` on a running API |
| receive webhooks and check their signatures | [Receiving webhooks](docs/receiving-webhooks.md) |
| know when it retries, gives up or disables an endpoint | [How delivery works](docs/delivery.md) |
| run it: settings, containers, health checks, dashboard, encryption | [Running Hookrelay](docs/running.md) |
| put it on a server with HTTPS, update it and back it up | [Put it on a server](docs/deploy.md) |
| know what it does not do | [Known limitations](docs/limitations.md) |
| know why it is built this way | [Decision records](docs/adr/README.md), [the plan](docs/PLAN.md) |
| see how it was load tested | [Load test](docs/LOAD_TEST.md), [database pool](docs/perf/db-pool.md) |
| know what a crash costs | [Chaos test](docs/CHAOS_TEST.md) |
| report a security problem, privately | [Security policy](SECURITY.md) |

## Known limits

- Events can arrive **out of order** and, rarely, **twice**.
- Secrets are encrypted with a key from the environment, not a KMS, and **event
  payloads are not encrypted**.
- **Very large integers** in a payload are rounded: send them as strings.
- One endpoint gets at most 5 requests at a time by default (one setting for all).
- The dashboard has **one shared password**: no user accounts, no audit trail.

[The full list](docs/limitations.md).

## Development

| Command | |
|---|---|
| `npm test` | Unit + integration tests (run `docker compose up -d` first) against real Postgres and Redis |
| `npm run lint` · `npm run typecheck` · `npm run build` | oxlint (type-aware) · `tsc` · Nest build |
| `npm run format` · `npm run format:check` | Prettier: rewrite · only check, on the files CI checks |
| `npm run check` | What CI's `Lint, typecheck, build, test` check covers: format check, lint, typecheck, build, `openapi:check`, tests (needs `docker compose up -d`) |
| `npm run openapi` | Rewrite `docs/openapi.json` after changing a route, a request or a response; CI fails while it is out of date |
| `npm run check:dashboard` | What CI's dashboard job runs (after `npm ci` in `dashboard/`) |
| `npm run chaos` | Kills the API, workers, Postgres and Redis at random under load and checks that nothing is lost ([chaos test](docs/CHAOS_TEST.md)) |
| `npm run db:migrate -- --name <change>` | New migration after editing `prisma/schema.prisma`; then `npm run db:generate` |
| `docker build --target api\|worker\|migrate .` | Images, non-root: `api` and `worker` about 330 MB; `migrate`, which keeps the development tools, about 970 MB |
| `docker build dashboard` | The dashboard's image (Next.js standalone, non-root) |

`package.json` overrides `effect` and `mysql2`, which the Prisma CLI pins at
versions with known security advisories. `npm audit` still reports `glob` and
`minimatch`, through Jest, ts-jest and the Nest CLI. Those tools only work on
this project's own files, and the `api` and `worker` images don't contain them
(`npm audit --omit=dev` finds nothing).

```
src/
  main.ts / worker.ts        two entry points, one codebase
  events/ endpoints/ applications/ stats/   API modules
  delivery/                  worker: attempt service, retry policy, classifier, sender, reconciler
  signing/ security/ rate-limit/     HMAC signing, SSRF guard, Redis limiters
  crypto/                    encryption of stored secrets and bot tokens
test/                        integration tests (mock receiver, fake Telegram, real worker)
scripts/                     the demo service and a demo receiver
dashboard/                   Next.js dashboard
loadtest/                    k6 script, measuring sink, cluster harness, chaos test
docker/                      for the compose files: Caddy, backup and restore, checks
docs/                        guides, plan, progress, decision records, load test
```

Integration tests simulate receivers that are down, slow, or answer with every
status class, plus crashes and concurrent workers.

## License

[MIT](LICENSE)
