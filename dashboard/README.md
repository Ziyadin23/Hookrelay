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
opening the error page. On an endpoint's page only the rows on screen are known:
a newer delivery hidden by the filter or on an earlier page is caught by the
API's refusal, which is shown the same way.

| Command | |
|---|---|
| `npm test` | Unit tests for the pure helpers in `lib/` (`node --test`) |
| `npm run lint` / `typecheck` / `build` | Same checks CI runs |
