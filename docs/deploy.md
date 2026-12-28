# Put it on a server

For somebody who has rented a small server and wants Hookrelay on it, with HTTPS.
One file, `docker-compose.prod.yml`, runs everything on that one machine: Caddy,
which gets the certificates and takes every request, the API, the worker, the
dashboard, Postgres and Redis. Only Caddy can be reached from outside. To try it
without a server first, see [on your own computer](#try-it-on-your-own-computer).

## What you need

- A server with Linux and a public IP address, with about 2 GB of memory. Idle,
  Hookrelay uses about 250 MB of it. Building the images takes more: each one
  needs about half a gigabyte, and Docker builds several at once. On a smaller
  server, [build them somewhere else](#if-the-server-is-too-small-to-build-the-images).
- A domain, and two names under it for this server, for example
  `api.example.com` and `hooks.example.com`.
- Ports 80 and 443 open from the internet (and 443 over UDP, for HTTP/3), next
  to the port you use for SSH.

## 1. Point the two names at the server

In your domain's DNS settings, add an `A` record for each name with the server's
IPv4 address, and an `AAAA` record if it has an IPv6 address. Check from the
server:

```bash
getent hosts api.example.com
```

Go on only when it shows the server's address, for both names. Caddy asks for the
certificates at the first start, and a certificate authority limits how often it
may be asked for a name that doesn't work.

## 2. Install Docker

Install Docker Engine with its Compose plugin, the way Docker describes it for
your Linux: <https://docs.docker.com/engine/install/>. `docker compose version`
should then print a version. The commands below need `sudo`, or your user in the
`docker` group (which gives it the power of `root`).

On most servers Redis warns that "memory overcommit" is off. Turn it on, so that
Redis can always write its data to disk:

```bash
echo 'vm.overcommit_memory = 1' | sudo tee /etc/sysctl.d/99-redis.conf
sudo sysctl --system
```

## 3. Get Hookrelay and write the settings

```bash
git clone https://github.com/Ziyadin23/Hookrelay.git && cd Hookrelay
cp .env.prod.example .env && chmod 600 .env
mkdir backups    # for the database backups, which will belong to you
nano .env
```

Fill in every empty value except `HOOKRELAY_API_KEY`. The line above each one says
how to make it. Other settings can go in the same file
([`.env.example`](../.env.example) describes them).

Keep a copy of `SECRETS_ENCRYPTION_KEY` somewhere else, such as in a password
manager. If the server is lost, the key is lost with it, and then the signing
secrets and bot tokens in the database can't be read, not even from a backup
([Encryption at rest](running.md#encryption-at-rest)).

## 4. Start it

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml ps
```

The first start builds the images, which takes a few minutes. After about half a
minute `ps` shows `api`, `worker` and `dashboard` as `healthy`. Then, with your
own name:

```bash
curl https://api.example.com/health/ready
```

answers `{"status":"ok",...}`, and `http://` is redirected to `https://`. If
there is no certificate, Caddy says why:
`docker compose -f docker-compose.prod.yml logs caddy`. Most often a DNS record is
wrong or port 80 or 443 is closed. Caddy tries again by itself.

## 5. Create an application, and give the dashboard its key

The dashboard shows one application and needs that application's API key. There
is no application yet. Create one with your admin key:

```bash
. ./.env    # loads the settings into this terminal
curl -s -X POST "https://$API_DOMAIN/v1/applications" \
  -H "Authorization: Bearer $ADMIN_API_KEY" -H 'content-type: application/json' \
  -d '{"name":"my app"}'
```

The answer holds `"apiKey":"hr_..."`. It is shown only this once. Put it in `.env`
after `HOOKRELAY_API_KEY=`, and run `up` again, which restarts the dashboard with
it:

```bash
docker compose -f docker-compose.prod.yml up -d
```

Now open `https://hooks.example.com` and log in with `DASHBOARD_PASSWORD`.

## 6. Your first delivery

In the dashboard, open **Endpoints**, then **New endpoint**, and give it the
address of something on the internet that takes `POST` requests over HTTPS. No
receiver yet? A site such as <https://webhook.site> gives you an address and shows
what arrives there. It is someone else's service, so send it only test data.
Private addresses, such as `localhost`, the other containers or your private
network, are refused. The server's own public name is not private, so it is
accepted.

On the endpoint's page, press **Send test event**. The page of that event shows
the attempt and what the receiver answered.

The same with `curl` is in [Using the API](api.md#a-first-event) (with
`https://api.example.com` in place of `localhost:3000`). How your receiver checks
the signature: [Receiving webhooks](receiving-webhooks.md).

## Update to a new version

```bash
cd Hookrelay
docker compose -f docker-compose.prod.yml exec backup sh /usr/local/bin/backup.sh now
git pull
docker compose -f docker-compose.prod.yml pull caddy postgres redis
docker compose -f docker-compose.prod.yml build --pull   # the old version keeps running
docker compose -f docker-compose.prod.yml down      # stops everything; your data stays
docker compose -f docker-compose.prod.yml up -d     # migrations first, then the new processes
docker image prune -f                               # deletes the old images
```

`pull` and `--pull` fetch newer base images, so that fixes in them arrive:
without it, nothing ever updates Caddy, which faces the internet.

The order matters. The database migrations run before the new API and worker
start, and by then the old ones have to be stopped, so that no old process works
on a database it doesn't understand
([an example](running.md#upgrading-from-a-version-without-encryption)). The API
doesn't answer while it restarts, so whoever sends events has to try again.
**Never add `-v` to `down`:** it deletes the database and the certificates.

### If an update goes wrong

A migration can't be undone, so go back to the old version **and** to the
database from before it. Restoring alone is not enough: with the new code still
there, `up -d` runs the same migration again.

```bash
git checkout 1a2b3c4   # the commit from before: git reflog shows it below "pull"
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml down
docker/restore.sh backups/hookrelay-20270101-030000.dump   # made before the update
docker compose -f docker-compose.prod.yml up -d
```

Use `down` here, not `stop` as for a plain [restore](#restore), so that `up -d`
makes new containers from the old images. What was accepted after the dump is
[lost](#what-you-lose-with-a-restore). The dump is kept for 7 days, so don't wait
longer. Before the next update, run `git checkout main`.

## What to watch

- `https://api.example.com/health/ready`: `503` when Postgres is down, `200` with
  `"degraded"` when Redis is. A monitor that calls a URL from outside can watch
  it.
- `docker compose -f docker-compose.prod.yml ps`: a worker that is `unhealthy`
  has stopped delivering. Nothing restarts it for you:
  `docker compose -f docker-compose.prod.yml stop worker`, and then
  `docker compose -f docker-compose.prod.yml up -d`. An `unhealthy` `backup`
  means the newest backup is more than an hour late: its log says why.
- The disk (`df -h`). Events are deleted after `EVENT_RETENTION_DAYS` (30), and
  each container's log is kept to 30 MB.
- Logs: `docker compose -f docker-compose.prod.yml logs -f api worker`.

With Docker, the containers start again after a crash and after a reboot. With
Podman, a crashed container other than Postgres or Redis stays down until the
next `up -d`, Caddy included; [In containers](running.md#in-containers) says why,
and what a reboot needs. Caddy renews the certificates by itself.

## Backups

The `backup` service writes a compressed dump of the database into `backups/`
once a day and keeps each one for 7 days. A dump gets its name only after it was
read back in full, and old ones are deleted only after a new one succeeded.
`BACKUP_EVERY_HOURS`, `BACKUP_KEEP_DAYS` and `BACKUP_DIR` in `.env` change that.
To make one now:

```bash
docker compose -f docker-compose.prod.yml exec backup sh /usr/local/bin/backup.sh now
```

**Copy them to another machine.** A backup on the same disk is gone with that
disk. For example, once a day on your own computer:

```bash
rsync -a you@your-server:Hookrelay/backups/ hookrelay-backups/
```

A dump holds everything, your events' data included, so only you (and `root`) can
read the files. `SECRETS_ENCRYPTION_KEY` is **not** in them: without the copy from
[step 3](#3-get-hookrelay-and-write-the-settings), a restored database has
signing secrets and bot tokens that nothing can read. If you change the key,
keep the old one for as long as you keep dumps made with it. After restoring such
a dump, put the old key into `SECRETS_ENCRYPTION_KEY_PREVIOUS` in `.env`, run
`up -d`, and go on with steps 3 and 4 of
[Changing the key](running.md#changing-the-key).

### What you lose with a restore

Everything since the backup, so up to a day:

- **Events accepted after the backup are gone.** If your application sends them
  again with the same `Idempotency-Key`, one that is in the backup is not stored
  twice (keys count for 24 hours). One that isn't is stored as new, with a new
  `webhook-id`, **even if it was delivered before**. So send again only what you
  sent after the backup (the file name has its time, in UTC), and let receivers
  also check something of your own, such as an order number.
- **Deliveries that were waiting at the time of the backup are sent after the
  restore**, also those that had gone out since, with the same `webhook-id`.
- **Changes are undone:** an API key or a signing secret that you rotated is the
  old one again, and a deleted endpoint is back. Do these again.

### Restore

```bash
docker compose -f docker-compose.prod.yml stop api worker
docker/restore.sh backups/hookrelay-20270101-030000.dump   # the file you want
docker compose -f docker-compose.prod.yml up -d
```

(With Podman: `COMPOSE='podman compose' docker/restore.sh ...`.) The command
refuses while the API or the worker runs, or anything else is connected to the
database. It loads the dump into a new database and swaps that in only when the
whole dump was loaded, so a broken file leaves the old database as it was. If it
is cut off, with Ctrl-C for example, run it again: until then the database is the
old one or already the restored one, never half of one. What is in the database
now is deleted: make a backup first if you want to keep it.
While the API is stopped, your application gets errors and has to send those
events again.

On a new server, do steps 1 to 3 with the **same** `SECRETS_ENCRYPTION_KEY`, copy
a dump into `backups/`, run `docker/restore.sh`, and go on with step 4.

**Redis needs nothing.** It holds only reminders, and the database says what is
left to do. A job for a delivery that the restored database doesn't have, or has
at another attempt, does nothing. A waiting delivery whose job is gone is put
back in the queue once it is a minute overdue. That also covers a new server,
with an empty Redis.

**How long it takes.** In the drill that CI runs on every change, a database of
87 MB (100,000 old events, a 6 MB dump) was restored in 4 s, and the whole
command took 5 s, with Postgres starting on an empty disk. A delivery that was
waiting went out about a minute later. A larger database takes longer.
`docker/drill.sh` does the same on your machine, with a copy of the setup that
never touches yours.

**When a dump a day is not enough.** Archiving the write-ahead log (point-in-time
recovery) loses minutes instead of a day, but needs a second place to write to all
the time, and more to set up and to check. It is worth it when your application
can't send a day of events again, and losing them would cost more than that work
([ADR 0017](adr/0017-a-dump-a-day.md)).

## Change a password or a key

`ADMIN_API_KEY`, `REDIS_PASSWORD` and `DASHBOARD_PASSWORD`: change it in `.env`
and run `up -d`. `POSTGRES_PASSWORD` is read only when the database is created, so
change it in the database first:

```bash
docker compose -f docker-compose.prod.yml exec postgres \
  psql -U hookrelay -c "ALTER USER hookrelay PASSWORD 'the new one'"
```

then in `.env`, then `up -d`. For `SECRETS_ENCRYPTION_KEY`, follow
[Changing the key](running.md#changing-the-key), with `-f docker-compose.prod.yml`
in each `docker compose` command. An application's API key is changed through the
API, and the old one can keep working for a while:
[Rotating an API key](api.md#rotating-an-api-key). If it is the dashboard's, put
the new one in `.env` and run `up -d`.

## If the server is too small to build the images

You can tell by a build that stops with `Killed`, or with exit code 137: the
memory ran out. Then build on your own computer, which must have the same kind
of processor as the server, and copy the images over:

```bash
docker build --pull --target api -t hookrelay-prod-api .
docker build --pull --target worker -t hookrelay-prod-worker .
docker build --pull --target migrate -t hookrelay-prod-migrate .
docker build --pull -t hookrelay-prod-dashboard dashboard
docker save hookrelay-prod-api hookrelay-prod-worker hookrelay-prod-migrate hookrelay-prod-dashboard |
  gzip | ssh you@your-server 'gunzip | docker load'
```

On the server, start them without `--build`:
`docker compose -f docker-compose.prod.yml up -d`. To update, build and copy
first, then on the server `git pull`, `pull caddy postgres redis`, `down` and
`up -d`.

## Try it on your own computer

No domain is needed. Names ending in `.localhost` mean your own computer, and
Caddy signs certificates for them itself. In `.env`, set
`API_DOMAIN=api.localhost` and `DASHBOARD_DOMAIN=hooks.localhost`, then follow
steps 4 to 6 with these names.

With Podman, write `podman compose` where this page says `docker compose`.
Rootless Podman can't use ports below 1024: also set `HTTP_PORT=8080` and
`HTTPS_PORT=8443`, and use `https://api.localhost:8443` and
`https://hooks.localhost:8443`. If `up -d` fails after a change to `.env`, run
`down` and then `up -d`.

Your browser warns about the certificate, because it doesn't know Caddy's
authority: accept the warning. `curl` needs Caddy's root certificate. Get it
like this, and add `--cacert /tmp/caddy-root.crt` to each `curl` command:

```bash
docker compose -f docker-compose.prod.yml exec -T caddy \
  cat /data/caddy/pki/authorities/local/root.crt > /tmp/caddy-root.crt
curl --cacert /tmp/caddy-root.crt https://api.localhost/health/ready
```

`docker/check-prod.sh` checks the whole setup, as CI does on every change.
`docker compose -f docker-compose.prod.yml down -v` removes it, with its data.

## What this doesn't cover

- **One server.** When it is down, Hookrelay is down.
- **Copies of the backups elsewhere.** They stay on this server until you copy
  them.
- **Point-in-time recovery:** a restore goes back to the last dump.
- **Telling you** that the server is down or the disk is full.
- **Securing the server itself:** SSH, updates of its operating system, its
  firewall.
- **Limiting login attempts in Caddy.** The dashboard answers one wrong password a
  second ([ADR 0014](adr/0014-dashboard-login.md)).
- **Protecting `.env`:** whoever can read it, or use Docker on the server, can
  read everything.
- **Ready-made images:** you build them yourself.
