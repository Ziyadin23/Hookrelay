#!/bin/bash
# One load-test run: sink + 2 API processes + 1 worker, k6 in a container, Postgres sampled each second.
#   docs/perf/db-pool/run.sh <label> <apiPool> <workerPool> <repeat> [vus=50] [seconds=40]
# Pool sizes are DATABASE_POOL_SIZE (0 = automatic). On a commit from before that setting existed,
# apply pool-sampler.patch first: it reads POOL_MAX instead (exported below too) and logs POOLSTAT lines.
# Needs: docker compose up -d, an empty database hookrelay_load (npx prisma migrate deploy against it),
# redis db 7, npm run build. It empties ONLY hookrelay_load and redis db 7.
set -u
LABEL=$1; APIPOOL=$2; WORKERPOOL=$3; REP=$4; VUS=${5:-50}; DUR=${6:-40}
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(git -C "$HERE" rev-parse --show-toplevel)
OUT=${OUT:-/tmp/db-pool-runs}; RUN=$OUT/$LABEL-$REP; rm -rf "${RUN:?}"; mkdir -p "$RUN"; chmod 777 "$RUN"
cd "$ROOT"
# Wait for a quiet machine: no jest, no other k6, 1-minute load under 3.
for i in $(seq 1 120); do
  J=$(pgrep -f "jest.js" | wc -l); K=$(podman ps --format '{{.Names}}' | grep -c k6)
  L=$(cut -d' ' -f1 /proc/loadavg)
  if [ "$J" = 0 ] && [ "$K" = 0 ] && awk "BEGIN{exit !($L < 3)}"; then break; fi
  sleep 5
done
echo "$LABEL#$REP start: load $(cut -d' ' -f1-3 /proc/loadavg) jest=$(pgrep -f jest.js | wc -l)" | tee "$RUN/info.txt"
node "$HERE/reset.mjs"
export NODE_ENV=production LOG_LEVEL=warn ALLOW_PRIVATE_URLS=true INGEST_RATE_LIMIT_PER_SECOND=0 ENDPOINT_MAX_CONCURRENCY=100 WORKER_CONCURRENCY=50
export ADMIN_API_KEY=load-admin-key-0123456789abcdef0123456789 REDIS_URL=redis://localhost:6379/7
# A throwaway key: every run starts from an empty database.
export SECRETS_ENCRYPTION_KEY=$(node -p "require('crypto').randomBytes(32).toString('base64')")
BASE=postgresql://hookrelay:hookrelay@localhost:5432/hookrelay_load
PORT=4100 node loadtest/sink.ts > "$RUN/sink.log" 2>&1 & SINK=$!
POOL_MAX=$APIPOOL DATABASE_POOL_SIZE=$APIPOOL DATABASE_URL="$BASE?application_name=api" PORT=3930 API_PROCESSES=2 node loadtest/cluster.ts > "$RUN/api.log" 2>&1 & API=$!
POOL_MAX=$WORKERPOOL DATABASE_POOL_SIZE=$WORKERPOOL DATABASE_URL="$BASE?application_name=worker" node dist/worker.js > "$RUN/worker.log" 2>&1 & WORKER=$!
for i in $(seq 1 60); do curl -s -o /dev/null http://127.0.0.1:3930/health && break; sleep 0.5; done
curl -s -X POST http://127.0.0.1:4100/reset
node "$HERE/sample-pg.mjs" "$RUN/pg.jsonl" $((DUR+25)) & SAMPLER=$!
podman run --rm --name "k6-load-$LABEL-$REP" -i --network host -e ADMIN_API_KEY=$ADMIN_API_KEY -e API_URL=http://localhost:3930 \
  -e MODE=closed -e VUS="$VUS" -e DURATION="${DUR}s" -v "$ROOT/loadtest:/scripts:Z" -v "$RUN:/out:Z" \
  docker.io/grafana/k6 run --summary-export=/out/k6.json /scripts/ingest.js > "$RUN/k6.log" 2>&1
sleep 15   # let the worker drain
curl -s http://127.0.0.1:4100/stats > "$RUN/sink-stats.json"
echo "end: load $(cut -d' ' -f1-3 /proc/loadavg) jest=$(pgrep -f jest.js | wc -l)" | tee -a "$RUN/info.txt"
wait $SAMPLER 2>/dev/null
# Stop everything this run started, by PID and container name.
kill -TERM $WORKER $API 2>/dev/null; sleep 3; kill $SINK 2>/dev/null; kill -9 $WORKER $API 2>/dev/null
podman rm -f "k6-load-$LABEL-$REP" >/dev/null 2>&1
node "$HERE/summarize.mjs" "$RUN" "$LABEL" "$REP" "$APIPOOL" "$WORKERPOOL" | tee -a "$OUT/results.jsonl"
