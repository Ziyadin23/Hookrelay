# Hookrelay dashboard

A small Next.js app for one Hookrelay application: an overview of what is wrong,
endpoints (create, edit, delete, signing secret, enable/disable, test event,
dead-letter view), recent events, attempt history per event, retry and replay.

```bash
cp .env.example .env.local   # API URL, an application's API key, a password
npm install
npm run dev                  # http://localhost:3001
```

The API key is read only on the dashboard's server (server components and
Server Actions). `lib/api.ts` imports `server-only`, so the build fails if it
is ever pulled into browser code. The browser never sees the key and the API
needs no CORS.

## Login

The dashboard acts as one application, so there is one password and no user
accounts: whoever knows it can do everything the dashboard does.

- **`DASHBOARD_PASSWORD`** (in `.env.local` or the environment): at least 12
  characters, and not the placeholder from `.env.example`. Generate one with
  `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"`.
  In a `.env` file write a `$` as `\$`: Next.js reads `$NAME` as another variable.
- **Without it the dashboard only says what to set**, and shows no data.
- **`DASHBOARD_LOGIN=off`** switches the login off, for a dashboard behind a proxy
  that has its own. Any other value counts as a mistake: the dashboard then shows
  only what to set.

A session is a cookie that holds an expiry time, 12 hours ahead, and an HMAC over
it, signed with a key derived from the password (scrypt). The server stores
nothing. The cookie is `HttpOnly` and `SameSite=Lax`, and `Secure` when the browser
came over HTTPS. Changing the password ends every session. "Log out" deletes the
cookie from this browser; a copy of it, if someone made one, works until it
expires. The check is in `lib/api.ts`, in front of every call to the API, so a new
page or button is covered without doing anything. Why it is built this way:
[ADR 0014](../docs/adr/0014-dashboard-login.md).

**What it protects against, and what it doesn't:**

- Wrong passwords are looked at one at a time and answered after a second, and at
  most five attempts are in line at once. So a guesser gets about one try a second,
  however many requests they send. That is far too slow for a random password of 12 characters,
  but not for a word with a number after it.
- While someone floods the login, your own attempt can be refused ("Too many
  attempts at once") until they stop. The count is per dashboard process and for
  everyone, not per address. For a public dashboard, also limit `/login` in the
  proxy in front of it.
- It does not encrypt anything. Over plain HTTP, others on the network can read the
  password and the cookie: use HTTPS for anything but `localhost`.

## Production, and keeping it private

```bash
npm run build && npm start   # http://localhost:3001, every interface
npm start -- -H 127.0.0.1    # this machine only
```

`HOOKRELAY_API_URL` and `HOOKRELAY_API_KEY` come from `.env.local` or the
process's environment, and are read on the server each time a page is built.

Set a password (above) and put HTTPS in front, with a reverse proxy, before
anyone else can reach it. [The server setup](../docs/deploy.md) does that with
Caddy. The proxy has to pass on the `Host` the browser asked
for (nginx: `proxy_set_header Host $http_host;`, or set `X-Forwarded-Host`):
Next.js refuses a form whose `Origin` is another host, so the login would fail with
"Something went wrong".

## Docker

`Dockerfile` builds Next's standalone server: the built app and only the parts of
`node_modules` it uses, run as a non-root user. `.dockerignore` keeps every `.env`
file out of the image, so give settings to the container. `GET /health` answers
`ok` without a session or the API, for the health check.

- `docker compose --profile app up -d --build` (in the repository root) runs it
  with the API and the worker, on <http://localhost:3001> for this machine only.
  It takes `HOOKRELAY_API_KEY` and `DASHBOARD_PASSWORD` from the root `.env`.
- The [demo](../README.md#try-it) gives it the key as a file:
  **`HOOKRELAY_API_KEY_FILE`** names a file that holds it (the convention for
  Docker secrets; `HOOKRELAY_API_KEY` wins if both are set). It is read on every
  call, so it may appear after the dashboard has started.

## The overview

`/` says in a sentence whether everything is being delivered, the worst problem
first: endpoints that need you (dead letters, or switched off by Hookrelay),
deliveries not tried for over two minutes, and failures that will be retried.
Under it are the failing endpoints, each linking to where you can act, then the
numbers and a chart of deliveries over time, for the last hour, 24 hours or 7
days (`?hours=`). The chart is SVG drawn on the server (`lib/chart.ts`), and the
same numbers are in a table. An application without endpoints is shown how to
create its first one.

It asks for new numbers every minute while the tab is visible. When an answer
has none (the API is busy, counting took too long, or it can't be reached), it
keeps the ones on screen and says why; the next good answer replaces them.

## Light and dark

It follows the system's setting; there is no switch. Every colour is a variable
in `app/globals.css` with a light and a dark value. `lib/contrast.test.ts` reads
that file, and no other. It fails on a colour written out in a rule's `color`,
`background`, `border`, `outline`, `fill` or `stroke`, on a variable without a
dark value, and on a pair below WCAG's minimum (4.5:1 for text, 3:1 for the
outline of a text box). So a new combination of colours goes into its lists. It
does not look at other properties, such as `box-shadow` or `border-top-color`.

## What it does when things go wrong

- **The session has run out** (after 12 hours): the next page load, click or
  automatic refresh goes to the login page.
- **The API can't be reached, times out, or refuses the key:** the page shows a
  panel with the cause and what to check (`HOOKRELAY_API_URL`,
  `HOOKRELAY_API_KEY`), and "Try again" asks the server for the page again.
  Every call to the API gives up after 10 seconds, except deleting an endpoint:
  the API deletes the delivery history before it answers, so that one waits 60.
  (Next.js hides the message of an error thrown from a page in production, so the
  pages render these themselves instead of throwing.)
- **A hand-edited filter or cursor** the API refuses shows "Invalid filter or
  cursor" with a link back to the first page. The event filter is an exact match
  on the event type, not a search.
- **An event page refreshes by itself** every few seconds while a delivery is due
  within a minute, and never in a hidden tab. Without JavaScript it asks you to
  reload it.
- **A page that is slow to come** dims the link you clicked, after 0.2 s.
- **Times** are shown relative ("5m ago") and, where exact, in UTC, because the
  pages are rendered on the server and its time zone is not yours.

## Endpoints

"New endpoint" is on the list of endpoints, "Edit" on an endpoint's page, and
"Delete endpoint" at the bottom of the edit page, in two steps. Deleting takes
the endpoint's delivery history with it; your events stay. To only stop
deliveries, disable the endpoint.

- **The forms have no rules of their own.** They send what was typed, and the
  API's answer is what you read: under the field it names, or above the button.
  What you typed is kept, except a bot token. That is never sent back to the
  browser, so paste it again.
- **An edit sends only what you changed**, so it doesn't undo what somebody else
  changed meanwhile, or have an unchanged URL checked again. An empty bot token
  keeps the token and chat ID; to change the chat ID, paste the token as well.
- **The signing secret** (HTTP endpoints) is not in the page until you press
  "Show secret". "Rotate secret…" makes a new one, and for 24 hours every request
  is signed with both. "Copy" is there over HTTPS or on `localhost`; elsewhere,
  select the secret and copy it. The box is folded away once the endpoint has
  deliveries.
- **Send test event** sends the endpoint a `hookrelay.test` event and opens that
  event's page, where the delivery can be watched. Test events are tagged "test".
- **Without JavaScript** the forms and buttons still work. Only "Copy", the
  refresh of the event page and the dimmed link need it.

## Retry and replay

**Retry now** takes the place of "Replay" while the latest delivery to an
endpoint is waiting for its next attempt. It brings that attempt forward and
adds none.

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
- **Replay missed events** (on an endpoint's page) sends it what it never got
  since an hour, a day, a week or 30 days ago: events with no delivery to it,
  or whose last one failed. Test events are left out, and so is the event that
  says this endpoint was disabled. The API looks at 500 events per call, so the
  dashboard calls it again for about 15 seconds, then says how many it has queued
  and offers "Continue" (`lib/replay-missed.ts`). Pressing it again later is
  safe: what was delivered or is still on its way is skipped.

A disabled button shows its reason as text next to it. The buttons that call the
API (test event, retry, replay, enable and disable) show the result in the same
place ("Replay queued", "2 endpoints skipped: disabled", or why the API refused)
instead of opening the error page. When the API refuses, the page is also drawn
again: it may have been out of date.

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
| `npm test` | Unit tests for the helpers in `lib/` (`node --test`) |
| `npm run test:e2e` | The built app (`npm run build` first) against a fake API: without a session no page or Server Action reaches it, and each page arrives whole, readable without JavaScript |
| `npm run lint` / `typecheck` / `build` | Same checks CI runs |
