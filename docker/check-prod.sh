#!/usr/bin/env bash
# Checks a running docker-compose.prod.yml from outside, as a browser or a caller
# sees it: HTTPS, the login, nothing published but Caddy, private addresses
# refused. CI runs it. To run it on your own computer, first follow "Try it on
# your own computer" in docs/deploy.md, then:
#
#   docker/check-prod.sh                              # or, with Podman:
#   COMPOSE='podman compose' docker/check-prod.sh
#
# Needs curl and jq. It reads .env, and deletes the application it creates. It
# restarts the dashboard twice: with that application's key, then with the one in
# .env again.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
. ./.env

compose="${COMPOSE:-docker compose} -f docker-compose.prod.yml"
http_port=${HTTP_PORT:-80}
https_port=${HTTPS_PORT:-443}

# A URL leaves out the port when it is the usual one.
https_url() { if [ "$https_port" = 443 ]; then echo "https://$1"; else echo "https://$1:$https_port"; fi; }
api=$(https_url "$API_DOMAIN")
dashboard=$(https_url "$DASHBOARD_DOMAIN")

tmp=$(mktemp -d)
application=
dashboard_has_our_key=
cleanup() {
  if [ -n "$application" ]; then
    get -X DELETE -H "authorization: Bearer $ADMIN_API_KEY" "$api/v1/applications/$application" || true
  fi
  # Back to the key in .env: the one of the application just deleted is dead.
  if [ -n "$dashboard_has_our_key" ]; then
    $compose up -d dashboard >"$tmp/up.log" 2>&1 || cat "$tmp/up.log" >&2
  fi
  rm -rf "${tmp:?}"
}
trap cleanup EXIT
fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# Caddy signs the certificates of .localhost names itself. curl gets its root
# certificate, so that it still checks them.
trust=()
if [[ $API_DOMAIN == *.localhost ]]; then
  $compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt >"$tmp/root.crt"
  trust=(--cacert "$tmp/root.crt")
fi
get() { curl --silent --show-error --max-time 10 "${trust[@]}" "$@"; }
# For a service that may still be starting.
wait_for() { get --fail --retry 60 --retry-delay 1 --retry-all-errors -o /dev/null "$1"; }

wait_for "$api/health/ready" || fail "the API is not ready at $api"
ready=$(get "$api/health/ready")
[[ $ready == *'"status":"ok"'* ]] || fail "readiness: $ready"
echo "ok: the API is ready at $api, over HTTPS"

for host in "$API_DOMAIN" "$DASHBOARD_DOMAIN"; do
  got=$(curl --silent --show-error -o /dev/null -w '%{http_code} %{redirect_url}' "http://$host:$http_port/health")
  [ "$got" = "308 $(https_url "$host")/health" ] || fail "http://$host:$http_port gave: $got"
done
headers=$(get -D - -o /dev/null "$api/health")
grep -qi '^strict-transport-security: max-age=' <<<"$headers" || fail "no HSTS header"
echo "ok: HTTP redirects to HTTPS, and HSTS is set"

# Docker and Podman both show a published port as "->". Only Caddy may have one.
engine=${compose%% *}
running=$($engine ps --filter label=com.docker.compose.project=hookrelay-prod --format '{{.Names}} {{.Ports}}')
grep -q caddy <<<"$running" || fail "Caddy is not running"
others=$(grep -- '->' <<<"$running" | grep -v caddy || true)
[ -z "$others" ] || fail "published besides Caddy: $others"
echo "ok: only Caddy publishes ports, so Postgres and Redis are not reachable"

created=$(get --fail -X POST "$api/v1/applications" -H "authorization: Bearer $ADMIN_API_KEY" \
  -H 'content-type: application/json' -d '{"name":"check-prod"}')
application=$(jq -r .id <<<"$created")
key=$(jq -r .apiKey <<<"$created")
for address in http://127.0.0.1/hook http://10.0.0.1/hook http://api:3000/hook; do
  answer=$(get -w ' %{http_code}' -X POST "$api/v1/endpoints" -H "authorization: Bearer $key" \
    -H 'content-type: application/json' -d "{\"url\":\"$address\"}")
  [[ $answer == *'private or reserved address'*' 400' ]] || fail "$address was not refused: $answer"
done
echo "ok: endpoints on private addresses are refused"

# The dashboard needs an application's key, which didn't exist when it started.
dashboard_has_our_key=yes
HOOKRELAY_API_KEY=$key $compose up -d dashboard >"$tmp/up.log" 2>&1 || fail "$(cat "$tmp/up.log")"
wait_for "$dashboard/health" || fail "the dashboard does not answer at $dashboard"

# Log in as a browser without JavaScript does: send the form back, with its
# hidden fields and the Origin of the page.
page=$(get --fail "$dashboard/login")
form=()
while IFS= read -r input; do
  name=$(sed -n 's/.* name="\([^"]*\)".*/\1/p' <<<"$input")
  value=$(sed -n 's/.* value="\([^"]*\)".*/\1/p' <<<"$input" |
    sed "s/&quot;/\"/g; s/&#x27;/'/g; s/&amp;/\&/g")
  form+=(--form-string "$name=$value")
done < <(grep -o '<input type="hidden"[^>]*>' <<<"$page")
answer=$(get -D - -o /dev/null -H "origin: $dashboard" "${form[@]}" \
  --form-string "password=$DASHBOARD_PASSWORD" "$dashboard/login")
grep -qi '^set-cookie: hookrelay_session=.*; secure' <<<"$answer" || fail "no Secure cookie: $answer"
cookie=$(sed -n 's/^set-cookie: \(hookrelay_session=[^;]*\).*/\1/pI' <<<"$answer")
overview=$(get --fail -H "cookie: $cookie" "$dashboard/")
[[ $overview == *'No endpoints yet.'* ]] || fail "the overview does not show the new application"
echo "ok: the login sets a Secure cookie, and the dashboard shows the application"
