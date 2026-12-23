# Hookrelay dashboard

A small Next.js app for one Hookrelay application: endpoints (enable/disable,
dead-letter view), recent events, attempt history per event, and replay.

```bash
cp .env.example .env.local   # HOOKRELAY_API_URL and an application's API key
npm install
npm run dev                  # http://localhost:3001
```

The API key is read only on the dashboard's server (server components and
Server Actions). `lib/api.ts` imports `server-only`, so the build fails if it
is ever pulled into browser code. The browser never sees the key and the API
needs no CORS.

## Production, and keeping it private

```bash
npm run build && npm start   # http://localhost:3001, every interface
npm start -- -H 127.0.0.1    # this machine only
```

`HOOKRELAY_API_URL` and `HOOKRELAY_API_KEY` come from `.env.local` or the
process's environment, and are read on the server each time a page is built.

**The dashboard has no login.** It acts as one application, whose API key it
holds: whoever can open it can read that application's events and payloads,
replay deliveries and disable endpoints. Keep it on a private network, bound to
`127.0.0.1`, or behind a reverse proxy that authenticates. The root
[README](../README.md#dashboard) says the same. It is not in `docker-compose.yml`
(only the API, the worker and the migrations are): run it on the host next to the
containers, with the API at `http://localhost:3000`.

## What it does when things go wrong

- **The API can't be reached, times out, or refuses the key:** the page shows a
  panel with the cause and what to check (`HOOKRELAY_API_URL`,
  `HOOKRELAY_API_KEY`), and "Try again" asks the server for the page again.
  Every call to the API gives up after 10 seconds. (Next.js hides the message of
  an error thrown from a page in production, so the pages render these
  themselves instead of throwing.)
- **A hand-edited filter or cursor** the API refuses shows "Invalid filter or
  cursor" with a link back to the first page. The event filter is an exact match
  on the event type, not a search.
- **An event page refreshes by itself** every few seconds while a delivery is due
  within a minute, and never in a hidden tab.
- **Times** are shown relative ("5m ago") and, where exact, in UTC, because the
  pages are rendered on the server and its time zone is not yours.

## Replay

A replay creates a new delivery, so the dashboard offers it only where the API
will accept it (`lib/replay.ts`, from the latest delivery of each endpoint):

- Only the **latest** delivery of an endpoint can be replayed. An older row
  shows "A newer delivery exists" instead.
- Never while that delivery is **pending** ("Delivery in progress").
- Only to an endpoint that **exists and is enabled** ("Endpoint was deleted",
  "Endpoint is disabled").
- **Replay failed deliveries** replays the endpoints whose latest delivery
  failed and are enabled; it is disabled when there are none, and says why. The
  API skips disabled endpoints, and the result says how many.

A disabled button shows its reason as text next to it. The buttons that call the
API (replay, enable and disable) show the result in the same place ("Replay
queued", "2 endpoints skipped: disabled", or why the API refused) instead of
opening the error page.

A replay adds a delivery and keeps the old one, so the history stays visible:

- A **failed** delivery with a newer one to the same endpoint is tagged
  **replayed**. The dead-letter tab still lists it.
- The counts on the events list cover every delivery, replays included.

On an endpoint's page the API says which rows have a newer delivery
(`hasNewerDelivery`), so this holds when the newer one is hidden by the filter or
is on another page. A replay made after the page was loaded is not known there:
while it is pending, the API refuses a second one, and the page shows why.

| Command | |
|---|---|
| `npm test` | Unit tests for the pure helpers in `lib/` (`node --test`) |
| `npm run lint` / `typecheck` / `build` | Same checks CI runs |
