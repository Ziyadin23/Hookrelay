#!/bin/sh
# Backs up the database of a server (docker-compose.prod.yml) and restores a
# backup. It runs in the backup service; docs/deploy.md says how to use it.
#
#   backup.sh schedule       a backup whenever the newest one is a day old
#   backup.sh now            one backup, now
#   backup.sh check          the health check: fails when the newest is too old
#   backup.sh restore NAME   replaces the database with that backup
#
# psql, pg_dump and the rest read PGHOST, PGUSER, PGPASSWORD and PGDATABASE.
set -eu
umask 077 # a backup holds everything: only its owner may read it

dir=${BACKUP_FOLDER:-/backups}        # the test uses a folder of its own
lock=${BACKUP_LOCK:-/tmp/backup.lock} # and a lock of its own
every=$((${BACKUP_EVERY_HOURS:-24} * 60))  # in minutes
keep=$((${BACKUP_KEEP_DAYS:-7} * 24 * 60)) # in minutes

log() { echo "$(date -u +%FT%TZ) $*"; }

# Is there a backup younger than $1 minutes?
newer_than() { [ -n "$(find "$dir" -name 'hookrelay-*.dump' -mmin "-$1")" ]; }

# One backup at a time: a second one waits, then makes its own. Two at once
# would delete each other's unfinished file. The lock goes when the function
# returns, because that closes file 9.
# Each step ends in `|| return 1`: `set -e` doesn't work in a function whose
# result the caller looks at, as `schedule` does.
backup() {
  flock 9 || return 1
  name=hookrelay-$(date -u +%Y%m%d-%H%M%S).dump
  partial=$dir/$name.partial
  rm -f "$dir"/*.partial # left by a run that was cut off
  # A temporary name until it is complete. Reading it all back also finds a file
  # that was cut short, which only listing its contents would not.
  if ! pg_dump --format=custom --file="$partial" || ! pg_restore --file=/dev/null "$partial"; then
    rm -f "$partial"
    return 1
  fi
  # The file belongs to whoever owns the folder, so that they can copy it.
  chown "$(stat -c %u:%g "$dir")" "$partial" || return 1
  mv "$partial" "$dir/$name" || return 1
  # Old ones go only now that a new one exists, and never the new one.
  find "$dir" -name 'hookrelay-*.dump' ! -name "$name" -mmin "+$keep" -delete
  log "backup: $name, $(du -h "$dir/$name" | cut -f1)"
} 9>"$lock"

restore() {
  file=$dir/$1
  [ -f "$file" ] || {
    echo "There is no backup $1 in the backup folder." >&2
    exit 1
  }
  # Postgres may have been started just now.
  tries=0
  until pg_isready -q; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { echo 'Postgres does not answer.' >&2; exit 1; }
    sleep 1
  done
  # Clients only: an autovacuum worker is listed under the database too, and
  # Postgres ends it by itself when the database is dropped.
  others=$(psql -d postgres -Atc "SELECT count(*) FROM pg_stat_activity
    WHERE datname = '$PGDATABASE' AND pid <> pg_backend_pid()
      AND backend_type = 'client backend'")
  [ "$others" = 0 ] || {
    echo "Something is still connected to the database ($others connections). Stop it first." >&2
    exit 1
  }
  start=$(date +%s)
  # What an earlier run may have left: a half-loaded database, or, if it was cut
  # off after the swap below, the old one (the main one is complete by then).
  # --force: Postgres can keep the session of a killed restore for hours.
  dropdb --if-exists --force restoring
  dropdb --if-exists "${PGDATABASE}_old"
  # Into a new database first: if that fails, the old one is as it was.
  createdb restoring
  # A restore that fails must not leave half a database on the disk.
  trap '[ $? = 0 ] || dropdb --if-exists restoring' EXIT
  pg_restore --exit-on-error --dbname=restoring "$file"
  # A dump carries no planner statistics: without them, queries plan blind.
  psql -d restoring -qc ANALYZE
  # The names change hands in one transaction: however this is cut off, there is
  # a complete database with the main name, the old one or the new one.
  # There is nothing to move away if somebody dropped the database by hand.
  psql -d postgres -q -v ON_ERROR_STOP=1 <<SQL
BEGIN;
SELECT 'ALTER DATABASE $PGDATABASE RENAME TO ${PGDATABASE}_old'
  FROM pg_database WHERE datname = '$PGDATABASE' \gexec
ALTER DATABASE restoring RENAME TO $PGDATABASE;
COMMIT;
SQL
  dropdb --if-exists "${PGDATABASE}_old"
  log "restored $1 in $(($(date +%s) - start)) s"
}

case ${1:-} in
  schedule)
    while true; do
      if ! newer_than "$every"; then
        backup || log 'backup failed, trying again in 10 minutes'
      fi
      sleep 600
    done
    ;;
  now) backup ;;
  check) newer_than $((every + 60)) ;; # an hour's grace
  restore) restore "${2:?restore needs the name of a backup}" ;;
  *)
    echo 'Usage: backup.sh schedule | now | check | restore NAME' >&2
    exit 2
    ;;
esac
