# Hookrelay

An open-source webhook delivery service. Your app sends events to Hookrelay's API.
Hookrelay stores each one, responds right away, and delivers it to every subscribed
endpoint: signed, retried with backoff, and dead-lettered after the final attempt.

> **Status:** under construction. Phase 1 (foundation) is done; see
> [`docs/PROGRESS.md`](docs/PROGRESS.md). The design is in [`docs/PLAN.md`](docs/PLAN.md).

## Quick start

Requires Node 22+ and Docker or Podman.

```bash
cp .env.example .env            # then set ADMIN_API_KEY to a long random string
docker compose up -d            # or: podman compose up -d
npm install                     # also generates the Prisma client
npx prisma migrate deploy
npm run start:dev               # API on http://localhost:3000
```

```bash
# Create an application (admin key) and save its API key: it's shown only once
curl -s -X POST localhost:3000/v1/applications \
  -H "Authorization: Bearer $ADMIN_API_KEY" -H 'content-type: application/json' \
  -d '{"name":"Acme"}'

# Register an endpoint (app key)
curl -s -X POST localhost:3000/v1/endpoints \
  -H "Authorization: Bearer hr_..." -H 'content-type: application/json' \
  -d '{"url":"https://example.com/webhooks","eventTypes":["order.paid"]}'
```

## Development

| Command | What it does |
|---|---|
| `npm test` | Unit and integration tests. Integration tests need `docker compose up -d` |
| `npm run test:unit` / `test:e2e` | One project only |
| `npm run lint` | oxlint, with type-aware rules |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run db:migrate` | Create and apply a migration after editing `prisma/schema.prisma` |

Integration tests use a separate `hookrelay_test` database, which compose creates on
first start, and Redis DB 1, so they never touch your dev data.
