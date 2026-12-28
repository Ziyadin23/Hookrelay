# Running Hookrelay

For whoever runs Hookrelay, on a laptop or on a server. The first start is in the
[README](../README.md#run-it-yourself); this page says what to watch out for
after that. A server, with HTTPS: [Put it on a server](deploy.md).

## Settings

Every setting is in [`.env.example`](../.env.example), with a comment on what it
does. (One is not there: `TELEGRAM_API_URL`, which the tests use to point at a
fake Telegram.) Three need care:

- **`ADMIN_API_KEY`** must be at least 32 characters, and the service refuses to
  start while it still begins with `change-me` (the placeholder in
  `.env.example`). Generate one with
  `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
- **`SECRETS_ENCRYPTION_KEY`** encrypts signing secrets and Telegram bot tokens in
  the database. It is 32 random bytes in base64 (not `base64url`), the same for
  every API and worker process, and the service refuses to start without it. Back
  it up: if it is lost, those secrets are lost
  ([Encryption at rest](#encryption-at-rest)).
- **`ALLOW_PRIVATE_URLS=true`** lets endpoints point at `localhost` while you
  develop. It also switches the SSRF guard off. `.env.example` sets it to `true`
  for development; set it to `false` in production (which is also what you get
  when it isn't set). When `NODE_ENV=production` and it is `true`, the API and
  the worker log a warning at startup. With it on, host names are looked up by the
  system resolver, so an endpoint whose name server never answers can delay other
  deliveries ([ADR 0012](adr/0012-resolve-host-names-with-c-ares.md)).

## On your own machine

`docker compose up -d` starts only Postgres and Redis. They are published on
`127.0.0.1` only: Postgres (5432) has a password written in `docker-compose.yml`
and Redis (6379) has none, so they must not answer on your network. Processes on
the same machine (`npm run start:dev`, the tests) reach them as `localhost`; the
containers below use the service names.

## In containers

`docker compose --profile app up -d --build` starts all of it: Postgres, Redis,
the migrations, the **API** (port 3000), the **worker** and the **dashboard**
(<http://localhost:3001>, this machine only). Only the API's port 3000 is
published on every interface, because it is the one meant to be reached, and it
has its own API-key authentication. All of it speaks plain HTTP. On a server, use
`docker-compose.prod.yml` instead ([Put it on a server](deploy.md)).

After a later `git pull`, run `docker compose --profile app down` and then that
`up` command again. The `down` is for Podman: `podman-compose` (seen with 1.6.0)
does not replace a container when only its image was rebuilt, so the old code
goes on running, and nothing tells you. `down` keeps your data, which is in
volumes; `down -v` deletes it.

The dashboard needs two things in `.env`: `HOOKRELAY_API_KEY`, an application's
key ([step 1 of the walkthrough](api.md#a-first-event)), and
`DASHBOARD_PASSWORD`. Without them it comes up and says so; add them and run the
command again.

The containers read your `.env` too: every setting in `.env.example` reaches them
(the dashboard's, listed at the end, only the dashboard), except `NODE_ENV`
(production in the images), `PORT` (fixed at 3000) and the two URLs (the
containers reach Postgres and Redis by service name). A setting that `.env` leaves
out has the app's own default; the two keys have none, so compose refuses to start
without them. A test keeps the lists in sync.

The `api`, `worker` and `dashboard` containers have `restart: unless-stopped`.
With Docker they restart if they crash and come back after a reboot, until you
stop them yourself. Postgres and Redis have no restart policy in
`docker-compose.yml`, so after a reboot start them with
`docker compose --profile app up -d`.

With Podman, a crashed API or worker stays down until the next `up -d`, and so
does the dashboard: `podman-compose` makes all three require the migration's
container, which has exited, and Podman does not restart such a container. For the
same reason `compose restart` does nothing to them, although it exits 0: use
`stop`, then `up -d`. After a reboot they all come back, Postgres and Redis too,
once you have switched that on. Rootless:
`systemctl --user enable podman-restart.service` and `loginctl enable-linger`
(without the second, they start only once you log in). As root:
`sudo systemctl enable podman-restart.service`.

## Health checks

`GET /health` is liveness: it answers while the API process can serve requests.
`GET /health/ready` is readiness: 503 if Postgres is down; Redis down is 200 with
`degraded`. Neither needs a key.

The worker has no HTTP port, so its health check is a heartbeat: while all of its
queue consumers are running it touches a file every 10 seconds, and the
container's check (`node dist/worker-healthcheck.js`, which an orchestrator can
also run as an exec probe) fails once the last beat is 30 seconds old. That
catches a worker that is up but wedged: a blocked event loop, or a consumer loop
that has stopped. `docker compose ps` then shows it `unhealthy`, and nothing
restarts it for you. It does not ask Redis or Postgres (that is readiness, which
`GET /health/ready` answers for the API). The beat needs a writable temp
directory: mount a tmpfs on `/tmp` if you make the root filesystem read-only.

The check is in the compose file as well as the Dockerfile because Podman builds
OCI images by default, and those drop a Dockerfile `HEALTHCHECK`; so are the
API's and the dashboard's (`GET /health`).

## Database connections

Every API and worker process keeps a pool of connections to Postgres, and Postgres
refuses new ones past `max_connections` (100 by default, 3 of them reserved for
superusers). `DATABASE_POOL_SIZE` is the most one process holds open; `0` (the
default) is automatic: **10 for the API**, and for the worker
**`WORKER_CONCURRENCY` (at least 10)**, because each running job reads its delivery
and later records the attempt, and with fewer connections than jobs they queue for
one. The load test measured that cost: a worker running 50 jobs on 10 connections
delivered about 300-340 events/s, and on 50 connections about 490-526/s
([perf/db-pool.md](perf/db-pool.md)).

Budget, so the sum stays under `max_connections`:

    API processes x API pool  +  workers x worker pool  +  about 5 (migrations, psql, backups)

For example, 2 API processes at 10 and one worker at 50 need 75 of the 97 usable.
Four APIs and two workers at 50 would need 145: raise `max_connections` on
Postgres, lower `WORKER_CONCURRENCY` or `DATABASE_POOL_SIZE`, or put PgBouncer in
front. If a process asks for a connection and none is free it waits; Prisma gives
up on a transaction that waited 2 seconds and the request fails with "Unable to
start a transaction". The load test could not produce that with a pool that was
only too small (the waits are milliseconds); it takes a database that stalls.

## The dashboard

```bash
cd dashboard && cp .env.example .env.local   # API URL, an application's key, a password
npm install && npm run dev                   # http://localhost:3001
```

It opens on an overview: whether everything is being delivered, what needs you,
and a chart of deliveries over time. It also shows events with delivery status
(filter by exact event type), attempt history per event, and endpoints with their
dead-letter queue. You can create, edit and delete endpoints there, show and
rotate their signing secrets, enable and disable them, send them a test event,
retry a waiting delivery now, and replay: failed deliveries, or everything an
endpoint missed. It follows the system's light or dark setting.

The API key stays on the dashboard's server. The key is the `apiKey` of an
application ([step 1 of the walkthrough](api.md#a-first-event)), not the admin
key. It works with either way of running the backend: `HOOKRELAY_API_URL` is
`http://localhost:3000` for `npm run start:dev` and for the containers alike. It
has a Docker image too, which `docker compose --profile app` and the
[demo](../README.md#try-it) use.

It asks for a password first (`DASHBOARD_PASSWORD`, at least 12 characters): one
for everyone, since the dashboard acts as one application. Without one it only
says what to set, and shows no data. Behind a proxy with its own login,
`DASHBOARD_LOGIN=off` switches it off.

For a production build: `npm run build && npm start` (port 3001). It listens on
every interface and speaks plain HTTP, so put HTTPS in front before anyone else
can reach it, as [the server setup](deploy.md) does (or keep it to this machine:
`npm start -- -H 127.0.0.1`). What the login protects against, and what a proxy
has to pass on: [`dashboard/README.md`](../dashboard/README.md).

To redo the pictures in `docs/images/`: take them from the
[demo](../README.md#try-it) about five minutes after it starts, in a browser
1100 px wide at 2× scale (the overview in light and in dark), then shrink each
with `magick in.png -strip -dither None -colors 256 PNG8:out.png`.

## Encryption at rest

Endpoint signing secrets and Telegram bot tokens are encrypted (AES-256-GCM) with
`SECRETS_ENCRYPTION_KEY` before they are stored. They can't be hashed like API
keys, because the worker needs the value itself to sign and to send
([ADR 0011](adr/0011-encrypt-secrets-at-rest.md)).

**It protects** against whoever gets a copy of the database (a dump, a backup, a
replica) or read-only access to it: they get no usable secret or token.

**It does not protect:**

- against someone who controls an API or worker process, which has the key;
- against someone who can write to the database. A ciphertext copied into another
  application's row does not decrypt, but a writer can replace an application's API
  key hash and then read its secrets through the API;
- anything else stored. Event payloads, chat IDs, the start of each receiver's
  response and endpoint URLs are readable, even a URL with a token in it;
- plain copies made before an upgrade. Old backups, the write-ahead log and disk
  space that Postgres has not reused yet can still hold the old values. If one of
  those may have leaked, rotate the secrets and replace the bot tokens.

### Upgrading from a version without encryption

The order matters. **An old worker can't read encrypted values, and does not notice:**
it signs with the encrypted text, and puts it in the Telegram URL as the bot token.
The requests are refused, so those deliveries fail for good and count towards
disabling the endpoint. So stop every old API and worker process before a new one
starts, and don't go back to the old version afterwards.

1. Generate a key and add it to `.env`, before anything else (with the new code in
   place, `docker compose` refuses every command, `down` included, while it is
   missing):

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   # in .env:  SECRETS_ENCRYPTION_KEY=<what it printed>
   ```

2. Stop **all** old API and worker processes.
3. Get the new code, and start the new API and worker.
4. Encrypt the values already stored. This is safe while the service runs, and safe to
   run twice.

With npm on the host (stop both processes before the pull: `start:dev` restarts them
as soon as the code changes):

```bash
git pull && npm ci && npx prisma migrate deploy && npm run build
npm run start:prod              # in a second terminal: npm run start:worker:prod
npm run secrets:encrypt         # in a third
```

With containers:

```bash
docker compose --profile app down
git pull
docker compose --profile app up -d --build
docker compose --profile app exec api npm run secrets:encrypt
```

`down`, not `stop`: with Podman, `up` after a `stop` starts the old containers
again, with the old code and without the new migrations
([more on this](#in-containers)).

The last command says what it did, for example
`Endpoints checked: 12, rewritten: 12, failed: 0.` If it can't convert an endpoint, it
names it with the reason and exits with 1; run it again once that is fixed.

### Changing the key

1. In `.env`, set `SECRETS_ENCRYPTION_KEY` to a new key and
   `SECRETS_ENCRYPTION_KEY_PREVIOUS` to the old one, which is then only used to read.
2. Restart **every** API and worker process (containers:
   `docker compose --profile app up -d`), so that all of them have both keys. One that
   still has only the old key can't read what the others write: it holds those
   deliveries until it is restarted.
3. Rewrite everything with the new key: `npm run secrets:encrypt` on the host, or
   `docker compose --profile app exec api npm run secrets:encrypt`. Go on only when it
   says `failed: 0`.
4. Remove `SECRETS_ENCRYPTION_KEY_PREVIOUS` and restart every process again, as in
   step 2.

Keep the old key for as long as you keep backups made while it was in use.

### Backing up the key

Keep a copy somewhere other than the database backups: a backup stored next to its key
is as good as plain text.

**If the key is lost, the secrets are lost.** With a new key in place the service runs,
but it sends nothing to an endpoint whose secret or token it can't read. Those
deliveries wait, without counting against the endpoint, and go out by themselves (within
10 minutes) once the values are replaced:

- HTTP endpoints: rotate the secret **twice**, and give the receiver the second one.
  After only one rotation the unreadable old secret still has to sign for 24 hours, so
  the deliveries go on waiting.
- Telegram endpoints: `PATCH` them with the bot token and chat ID. Rotate their signing
  secret twice too: nothing uses it, but `secrets:encrypt` reports it until you do.
