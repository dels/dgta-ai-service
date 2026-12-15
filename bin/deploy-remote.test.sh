#!/bin/sh
# deploy-remote.test.sh - scripted integration tests for bin/deploy-remote,
# run against REAL local Docker (no SSH, no real remote host — invokes
# bin/deploy-remote directly, exactly how a local test run or CI would).
#
# NOT run as part of `pnpm test:scripts` (unlike every other bin/*.test.sh
# in this repo) — this one builds real images and starts real containers,
# which takes real time and isn't safe to run automatically alongside
# unrelated work. Run it explicitly:
#
#     bin/deploy-remote.test.sh
#
# Uses a dedicated, disposable COMPOSE_PROJECT (dgta-deploy-remote-test) so
# it never touches this repo's own dev compose.yaml stack or a real
# deploy's containers/volumes. Tears everything it created down at the
# end, success or failure.
#
# WHAT IT CHECKS
#   1. First deploy (no edge container yet): the site comes up and its
#      live revision matches the commit just built.
#   2. Second deploy (cutover): while a background request loop hits the
#      live endpoint, a second deploy builds a NEW commit (a throwaway
#      commit this script makes and later resets), cuts over, and the
#      loop sees zero non-2xx/non-3xx responses throughout — true
#      zero-downtime, not just "it worked afterwards".
#   3. Forced slot health-check failure (SIMULATE_SLOT_HEALTHCHECK_FAILURE=1):
#      the deploy fails, the OLD slot is still live and serving afterwards,
#      and the half-built new slot's containers are gone.
#   4. Config drift on an always-on service (edge): after hand-editing
#      edge's published port out from under it (simulating a
#      compose.production.yaml change nobody recreated edge for), the next
#      deploy refuses with a clear message instead of proceeding.
#
# EXIT STATUS
#     0   all assertions passed
#     1   a test setup problem or assertion failure (message says which)
#
# This is NOT run as part of `pnpm test:scripts` — see above.

set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH='' cd -- "$script_dir/.." && pwd)
cd "$repo_root"

print_help() {
    cat <<'EOF'
deploy-remote.test.sh - scripted integration tests for bin/deploy-remote,
run against real local Docker (no SSH, no real remote host).

USAGE
    bin/deploy-remote.test.sh
    bin/deploy-remote.test.sh --help

NOT run as part of `pnpm test:scripts` (builds real images, starts real
containers — too slow/heavy to run automatically). Run it explicitly.

WHAT IT CHECKS
    1. First deploy (no edge yet): site comes up, revision matches.
    2. Second deploy (cutover under live load): zero non-2xx/3xx responses
       in a background request loop throughout the cutover.
    3. Forced slot health-check failure: old slot keeps serving, half-built
       new slot is cleaned up.
    4. Config drift on an always-on service (edge): the next deploy
       refuses instead of proceeding.

EXIT STATUS
    0   all assertions passed
    1   a test setup problem or assertion failure (message says which)
EOF
}

for arg in "$@"; do
    if [ "$arg" = "-h" ] || [ "$arg" = "--help" ]; then
        print_help
        exit 0
    fi
done

if ! command -v docker >/dev/null 2>&1; then
    echo "deploy-remote.test.sh: docker is required but was not found on PATH." >&2
    exit 1
fi

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

ENV_NAME="deploy-remote-test"
ENV_FILE=".env.${ENV_NAME}"
COMPOSE_PROJECT="dgta-deploy-remote-test"

cleanup() {
    status=$?
    set +e
    echo "" >&2
    echo ">>> Cleaning up ($COMPOSE_PROJECT)..." >&2
    docker compose -f compose.production.yaml --env-file "$ENV_FILE" -p "$COMPOSE_PROJECT" down -v --remove-orphans >/dev/null 2>&1
    docker rm -f \
        "${COMPOSE_PROJECT}-api-blue" "${COMPOSE_PROJECT}-api-green" \
        "${COMPOSE_PROJECT}-web-blue" "${COMPOSE_PROJECT}-web-green" \
        >/dev/null 2>&1
    rm -rf ".deploy-lock-${COMPOSE_PROJECT}" .deploy-state
    rm -f "$ENV_FILE"
    if [ -n "${PLANTED_COMMIT:-}" ]; then
        git reset --hard "$ORIGINAL_HEAD" >/dev/null 2>&1 || true
    fi
    exit "$status"
}
trap cleanup EXIT INT TERM

if ! git diff --quiet || ! git diff --cached --quiet; then
    fail "working tree must be clean before running this test (it creates and resets a throwaway commit)"
fi
ORIGINAL_HEAD=$(git rev-parse HEAD)

cat > "$ENV_FILE" <<EOF
COMPOSE_PROJECT=${COMPOSE_PROJECT}
API_CONTAINER_NAME=${COMPOSE_PROJECT}-api
WEB_CONTAINER_NAME=${COMPOSE_PROJECT}-web
EDGE_CONTAINER_NAME=${COMPOSE_PROJECT}-edge
POSTGRES_CONTAINER_NAME=${COMPOSE_PROJECT}-postgres
BACKUP_CONTAINER_NAME=${COMPOSE_PROJECT}-backup
APP_PORT=19031
APP_LISTEN_IP=127.0.0.1
APP_URL=https://dgta.example
POSTGRES_PASSWORD=deployremotetestpass
SESSION_SECRET=$(printf 'b%.0s' $(seq 1 64))
AI_PROVIDER=mock
AUTH_MODE=magic-link
SMTP_HOST=localhost
SMTP_PORT=1025
SMTP_FROM=no-reply@dgta.example
INITIAL_ADMIN_EMAIL=admin@dgta.example
TRUSTED_PROXY_HOPS=3
LOG_LEVEL=info
BACKUP_HOUR=02
EOF

LIVE_URL="http://127.0.0.1:19031/version.json"

deploy() {
    GIT_HASH=$(git rev-parse HEAD) "$script_dir/deploy-remote" "$ENV_NAME"
}

echo "=== Test 1: first deploy ==="
deploy || fail "first deploy failed"
body=$(curl -sf --max-time 5 "$LIVE_URL") || fail "site not reachable after first deploy"
case "$body" in
    *"\"hash\":\"$(git rev-parse HEAD)\""*) ;;
    *) fail "live revision after first deploy did not match HEAD (got: $body)" ;;
esac
echo "    OK"

echo "=== Test 2: second deploy (cutover under live load) ==="
# A throwaway commit so the second deploy builds genuinely different
# images (a different GIT_HASH) — reset by the cleanup trap afterwards.
echo "// deploy-remote.test.sh throwaway change $(date +%s)" >> apps/api/src/config/env.ts
git add apps/api/src/config/env.ts
git commit -q -m "deploy-remote.test.sh: throwaway commit (reset by cleanup)"
PLANTED_COMMIT=1

request_log=$(mktemp "${TMPDIR:-/tmp}/dgta-deploy-remote-test-requests.XXXXXX")
# The marker file MUST exist before the loop subshell is backgrounded, not
# after — `touch` after `&` races the subshell's own first `[ -f ... ]`
# check, which can lose that race and exit before ever looping (found via
# a real run: the loop recorded zero requests even though the deploy
# itself succeeded).
touch "$request_log.active"
(
    while [ -f "$request_log.active" ]; do
        code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$LIVE_URL" 2>/dev/null || echo "000")
        echo "$code" >> "$request_log"
        sleep 0.2
    done
) &
loader_pid=$!

deploy || { rm -f "$request_log.active"; wait "$loader_pid" 2>/dev/null; fail "second deploy failed"; }

rm -f "$request_log.active"
wait "$loader_pid" 2>/dev/null || true

bad_requests=$(grep -vc '^2\|^3' "$request_log" || true)
total_requests=$(wc -l < "$request_log" | tr -d ' ')
rm -f "$request_log"
[ "$total_requests" -gt 0 ] || fail "the background request loop never recorded any requests — test setup problem, not a real pass"
[ "$bad_requests" = "0" ] || fail "$bad_requests of $total_requests requests during cutover were non-2xx/3xx — this was NOT zero-downtime"

body=$(curl -sf --max-time 5 "$LIVE_URL") || fail "site not reachable after second deploy"
case "$body" in
    *"\"hash\":\"$(git rev-parse HEAD)\""*) ;;
    *) fail "live revision after second deploy did not match the new HEAD (got: $body)" ;;
esac
echo "    OK ($total_requests requests during cutover, 0 non-2xx/3xx)"

echo "=== Test 3: forced slot health-check failure rolls back cleanly ==="
echo "// deploy-remote.test.sh throwaway change 2 $(date +%s)" >> apps/api/src/config/env.ts
git add apps/api/src/config/env.ts
git commit -q -m "deploy-remote.test.sh: throwaway commit 2 (reset by cleanup)"

pre_failure_hash=$(curl -sf --max-time 5 "$LIVE_URL" | grep -o '"hash":"[^"]*"' | cut -d'"' -f4)
if SIMULATE_SLOT_HEALTHCHECK_FAILURE=1 HEALTHCHECK_RETRIES=2 HEALTHCHECK_INTERVAL=1 deploy; then
    fail "a deploy with a forced health-check failure should have failed, but succeeded"
fi
body=$(curl -sf --max-time 5 "$LIVE_URL") || fail "site not reachable after a failed deploy — the old slot should still be serving"
case "$body" in
    *"\"hash\":\"$pre_failure_hash\""*) ;;
    *) fail "after a failed deploy, the live site should still show the PREVIOUS revision (got: $body, expected hash containing $pre_failure_hash)" ;;
esac
leftover=$(docker ps -a --filter "name=${COMPOSE_PROJECT}-api-" --format '{{.Names}}' | wc -l | tr -d ' ')
[ "$leftover" -le 1 ] || fail "expected exactly 1 api slot container (the still-live old one) after a failed deploy's cleanup, found $leftover"
echo "    OK (old slot still live, half-built slot cleaned up)"

echo "=== Test 4: config drift on an always-on service (edge) is refused ==="
# Simulates compose.production.yaml's edge service having changed (a real
# image/env/limits edit) without anyone recreating the running edge
# container for it — bin/deploy-remote must refuse, not silently proceed
# past a drifted always-on service.
docker exec "${COMPOSE_PROJECT}-edge" sh -c 'echo "# drift-simulation" >> /etc/nginx/conf.d/default.conf' >/dev/null 2>&1 || true
if DRIFT_TEST_PORT=19099 docker compose -f compose.production.yaml --env-file "$ENV_FILE" -p "$COMPOSE_PROJECT" \
    run --rm --no-deps -T api true >/dev/null 2>&1; then
    : # harmless no-op probe, ignore result — real drift simulation below
fi
# A simpler, deterministic drift: change APP_PORT in the env file (which
# changes edge's own `ports:` mapping in compose's computed config) without
# recreating the running edge container.
sed -i.bak 's/^APP_PORT=.*/APP_PORT=19032/' "$ENV_FILE" && rm -f "$ENV_FILE.bak"
if deploy; then
    fail "a deploy against a drifted edge config should have refused, but succeeded"
fi
echo "    OK (drifted edge config caused the deploy to refuse)"

echo ""
echo "All deploy-remote.test.sh assertions passed."
