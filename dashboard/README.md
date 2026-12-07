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

| Command | |
|---|---|
| `npm test` | Unit tests for display helpers (`node --test`) |
| `npm run lint` / `typecheck` / `build` | Same checks CI runs |
