#!/usr/bin/env bash
# Replaces the database of a server (docker-compose.prod.yml) with a backup.
# Stop the API and the worker first, and start them again after:
#
#   docker compose -f docker-compose.prod.yml stop api worker
#   docker/restore.sh backups/hookrelay-20270101-030000.dump
#   docker compose -f docker-compose.prod.yml up -d
#
# With Podman, set COMPOSE='podman compose'.
set -euo pipefail
file=${1:?Usage: docker/restore.sh backups/NAME.dump}
cd "$(dirname "$0")/.."

read -ra compose <<<"${COMPOSE:-docker compose} -f docker-compose.prod.yml"
engine=${compose[0]}

# Ask the engine, not only Postgres: an idle API holds no connection, so the
# database can't tell that it is there.
states=$(for id in $("${compose[@]}" ps -q); do
  "$engine" inspect --format '{{.State.Running}} {{index .Config.Labels "com.docker.compose.service"}}' "$id"
done)
if grep -qE '^true (api|worker)$' <<<"$states"; then
  echo "The API or the worker is running. Stop them first:" >&2
  echo "  ${compose[*]} stop api worker" >&2
  exit 1
fi

"${compose[@]}" up -d postgres # a new server has no database running yet
"${compose[@]}" stop backup    # a backup in the middle would be in the way
# The restore itself refuses while anything is connected to the database.
"${compose[@]}" run --rm --no-deps -T backup restore "$(basename "$file")"
