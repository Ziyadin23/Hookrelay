#!/usr/bin/env bash
# Proves that a backup can be restored: starts its own copy of the server setup,
# sends events, backs up, deletes the database, restores, and looks at what gets
# delivered. On the way it makes a restore fail at its last step, and runs the
# next one over what that left. The copy has its own name, volumes, backup folder
# and passwords. It doesn't read .env, so it can't touch a real setup.
#
#   docker/drill.sh                              # or, with Podman:
#   COMPOSE='podman compose' docker/drill.sh
#
# Needs curl, jq and openssl. DRILL_EVENTS (100000) old events are put in the
# database first, so that the restore time says something. The API of the copy
# listens on 127.0.0.1:3917 (DRILL_API_PORT).
set -euo pipefail
cd "$(dirname "$0")/.."

events=${DRILL_EVENTS:-100000}
DRILL_API_PORT=${DRILL_API_PORT:-3917}
api=http://127.0.0.1:$DRILL_API_PORT

# Everything the compose file asks for, made up for this run.
BACKUP_DIR=$(mktemp -d)
ADMIN_API_KEY=$(openssl rand -hex 32)
SECRETS_ENCRYPTION_KEY=$(openssl rand -base64 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
REDIS_PASSWORD=$(openssl rand -hex 24)
DASHBOARD_PASSWORD=$(openssl rand -hex 16)
API_DOMAIN=drill.localhost
DASHBOARD_DOMAIN=drill-dashboard.localhost
export BACKUP_DIR ADMIN_API_KEY SECRETS_ENCRYPTION_KEY POSTGRES_PASSWORD \
  REDIS_PASSWORD DASHBOARD_PASSWORD API_DOMAIN DASHBOARD_DOMAIN DRILL_API_PORT

read -ra project <<<"${COMPOSE:-docker compose} -p hookrelay-drill --env-file /dev/null"
compose=("${project[@]}" -f docker-compose.prod.yml -f docker/drill.yml)
engine=${project[0]}
tmp=$(mktemp -d)

cleanup() {
  local status=$?
  # What the containers said, however the drill failed.
  [ "$status" = 0 ] || "${compose[@]}" logs --tail 40 api worker backup >&2 || true
  "${compose[@]}" down -v --remove-orphans >"$tmp/down.log" 2>&1 || cat "$tmp/down.log" >&2
  rm -rf "${tmp:?}" "${BACKUP_DIR:?}"
}
trap cleanup EXIT
fail() {
  echo "FAIL: $*" >&2
  exit 1
}
# until_ok WHAT SECONDS COMMAND...
until_ok() {
  local what=$1 seconds=$2 end=$((SECONDS + $2))
  shift 2
  until "$@"; do
    [ "$SECONDS" -lt "$end" ] || fail "$what: not after $seconds s"
    sleep 1
  done
}

sql() { "${compose[@]}" exec -T postgres psql -U hookrelay -v ON_ERROR_STOP=1 -Atq "$@"; }
# A job in the delivery queue: 1 if it is there, 0 if not.
job() { "${compose[@]}" exec -T redis redis-cli exists "hookrelay:deliveries:$1_1" | tr -d '\r'; }
no_job() { [ "$(job "$1")" = 0 ]; }
# How often the receiver got an event.
got() { "${compose[@]}" logs receiver 2>&1 | grep -c "got $1" || true; }
got_times() { [ "$(got "$1")" = "$2" ]; }

client() { curl --silent --show-error --max-time 10 -H 'content-type: application/json' "$@"; }
get() { client -H "authorization: Bearer $key" "$@"; }
# send NAME: sends an event with NAME as its Idempotency-Key. Prints the answer,
# with the HTTP status after it.
send() {
  get -w ' %{http_code}' -X POST "$api/v1/events" -H "idempotency-key: $1" \
    -d "{\"eventType\":\"order.paid\",\"payload\":{\"order\":\"$1\"}}"
}
id_of() { jq -r .id <<<"${1% *}"; }
status_of() { get -o /dev/null -w '%{http_code}' "$api/v1/events/$1"; }
delivered() { [ "$(get "$api/v1/events/$1" | jq -r '.deliveries[0].status')" = SUCCEEDED ]; }
restore() { COMPOSE="${project[*]}" docker/restore.sh "$dump"; }
sleeping() { [ "$(sql -c "SELECT count(*) FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(120)'")" = 1 ]; }
count_events() { sql -c 'SELECT count(*) FROM events'; }

echo '== start a copy of the server setup'
"${compose[@]}" up -d api worker backup receiver
until_ok 'the API is ready' 120 curl -sf -o /dev/null "$api/health/ready"

application=$(client --fail -X POST "$api/v1/applications" \
  -H "authorization: Bearer $ADMIN_API_KEY" -d '{"name":"drill"}')
key=$(jq -r .apiKey <<<"$application")
endpoint=$(get --fail -X POST "$api/v1/endpoints" -d '{"url":"http://receiver:4000/"}')

echo "== put $events old, delivered events into the database"
sql -v app="$(jq -r .id <<<"$application")" -v endpoint="$(jq -r .id <<<"$endpoint")" \
  -v n="$events" <<'SQL'
INSERT INTO events (id, application_id, event_type, payload, created_at)
  SELECT 'old' || i, :'app', 'order.paid',
    jsonb_build_object('order', i, 'customer', md5(i::text), 'note', md5((-i)::text)),
    now() - interval '2 days'
  FROM generate_series(1, :n) AS i;
INSERT INTO deliveries
    (id, event_id, endpoint_id, status, attempt_count, completed_at, created_at, updated_at)
  SELECT 'old' || i, 'old' || i, :'endpoint', 'SUCCEEDED', 1,
    now() - interval '2 days', now() - interval '2 days', now()
  FROM generate_series(1, :n) AS i;
INSERT INTO delivery_attempts
    (id, delivery_id, attempt_number, outcome, status_code, response_time_ms, response_body)
  SELECT 'old' || i, 'old' || i, 1, 'SUCCESS', 200, 20, 'ok'
  FROM generate_series(1, :n) AS i;
SQL
[ "$(count_events)" = "$events" ] || fail 'the old events are not there'

echo '== before the backup'
before=$(id_of "$(send before)")
until_ok 'an event is delivered' 30 delivered "$before"
"${compose[@]}" stop worker
waiting=$(id_of "$(send waiting)") # no worker: it waits

echo '== back up'
"${compose[@]}" exec -T backup sh /usr/local/bin/backup.sh now
dump=$(find "$BACKUP_DIR" -name 'hookrelay-*.dump' | sort | tail -n 1)

echo '== after the backup'
"${compose[@]}" start worker
until_ok 'the waiting event is delivered' 60 got_times "$waiting" 1
after=$(id_of "$(send after)")
until_ok 'the next event is delivered' 30 got_times "$after" 1
"${compose[@]}" stop worker
# This one leaves a job in the queue for a delivery that the backup doesn't have.
queued=$(id_of "$(send queued)")
left=$(get "$api/v1/events/$queued" | jq -r '.deliveries[0].id')
[ "$(job "$left")" = 1 ] || fail "no job for delivery $left in the queue"

echo '== restore refuses while something uses the database'
if restore 2>"$tmp/refused"; then fail 'it restored while the API was running'; fi
grep -q 'API or the worker is running' "$tmp/refused" || fail "$(cat "$tmp/refused")"
"${compose[@]}" stop api
# In the shell's background: podman-compose ignores `exec -d`.
"${compose[@]}" exec -T postgres psql -U hookrelay -c 'SELECT pg_sleep(120)' >/dev/null 2>&1 &
until_ok 'a connection is open' 30 sleeping
if restore 2>"$tmp/refused"; then fail 'it restored with a connection open'; fi
grep -q 'still connected' "$tmp/refused" || fail "$(cat "$tmp/refused")"
sql -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
  WHERE query = 'SELECT pg_sleep(120)'" >/dev/null

echo '== a restore that fails at its last step keeps the old database'
# Connects to the half-loaded database as soon as it is there, and stays. It
# can't take the main database's name then. It also stands for the session that
# Postgres keeps, for hours, of a restore that was killed.
"${compose[@]}" exec -T postgres sh -c '
  until psql -U hookrelay -d restoring -c "SELECT 1"; do sleep 0.1; done
  exec psql -U hookrelay -d restoring -c "SELECT pg_sleep(600)"' >/dev/null 2>&1 &
if restore 2>"$tmp/refused"; then fail 'it swapped in a database that is in use'; fi
grep -q '"restoring" is being accessed' "$tmp/refused" || fail "$(cat "$tmp/refused")"
[ "$(count_events)" = $((events + 4)) ] || fail 'the old database is not as it was'
echo 'ok: the old database is still there, with all its events'

echo '== the next restore works, although that session is still there'
[ "$(sql -d postgres -c "SELECT count(*) FROM pg_stat_activity WHERE datname = 'restoring'")" = 1 ] ||
  fail 'the session on the half-loaded database is gone'
# Nor does it need the old database: somebody may have dropped it by hand.
sql -d postgres -c 'DROP DATABASE hookrelay'
restore
[ "$(count_events)" = $((events + 2)) ] || fail 'the backup was not restored'
echo 'ok: restored'

echo '== lose the database'
# The containers go too, as on a new server: restore.sh has to manage without
# them. Those that depend on postgres first, which Podman insists on.
for service in api worker backup migrate postgres; do
  "$engine" rm -f "$("$engine" ps -aq --filter label=com.docker.compose.project=hookrelay-drill \
    --filter "label=com.docker.compose.service=$service")" >/dev/null
done
"$engine" run --rm --entrypoint find -v hookrelay-drill_postgres-data:/data \
  docker.io/library/postgres:17-alpine /data -mindepth 1 -delete

echo '== restore, and start again'
restore | tee "$tmp/restore.log"
# Column statistics: pg_restore writes none, so they come from ANALYZE.
[ "$(sql -c "SELECT count(*) > 0 FROM pg_stats WHERE tablename = 'events'")" = t ] ||
  fail 'the restored database has no planner statistics'
"${compose[@]}" up -d api worker backup receiver
until_ok 'the API is ready' 120 curl -sf -o /dev/null "$api/health/ready"

# The reconciler takes a delivery whose job is gone once it is 60 s overdue.
until_ok 'the event that waited in the backup is delivered' 180 got_times "$waiting" 2
until_ok 'and recorded' 10 delivered "$waiting"
echo 'ok: what waited at the time of the backup is delivered (again, with the same webhook-id)'
[ "$(got "$before")" = 1 ] || fail 'an event delivered before the backup was sent again'
echo 'ok: what was delivered before the backup is not sent again'
[ "$(status_of "$after")" = 404 ] || fail 'an event from after the backup is still there'
[ "$(status_of "$queued")" = 404 ] || fail 'an event from after the backup is still there'
until_ok 'the job left in the queue is dropped' 30 no_job "$left"
[ "$(got "$queued")" = 0 ] || fail 'an event that the backup does not have was delivered'
echo 'ok: what was accepted after the backup is gone, and its job in the queue does nothing'

answer=$(send before)
[ "${answer##* }" = 200 ] && [ "$(id_of "$answer")" = "$before" ] ||
  fail "an event in the backup, sent again: $answer"
answer=$(send after)
again=$(id_of "$answer")
[ "${answer##* }" = 202 ] && [ "$again" != "$after" ] ||
  fail "an event from after the backup, sent again: $answer"
until_ok 'it is delivered as a new event' 30 got_times "$again" 1
[ "$(got "$before")" = 1 ] || fail 'the replayed event was sent again'
echo 'ok: sent again with its Idempotency-Key, an event in the backup is not stored twice;'
echo '    one from after the backup is stored as new, with a new webhook-id'

echo "database: $(sql -c "SELECT pg_size_pretty(pg_database_size('hookrelay'))") with $events old events," \
  "dump: $(du -h "$dump" | cut -f1), $(grep -o 'restored .*' "$tmp/restore.log")"
echo 'ok: the drill passed'
