#!/bin/sh
# dev-up.test.sh - automated tests for bin/dev-up.
#
# Tests the parts of bin/dev-up that are cheaply testable without starting
# real containers or relying on a real clock, using PATH-shadowed `docker`
# and `sleep` mocks - no shell-testing framework/dependency is used.
# Optionally also runs one real end-to-end check if Docker is available,
# reachable, and this repo's own compose project has no containers running
# yet.
#
# USAGE
#     bin/dev-up.test.sh
#     bin/dev-up.test.sh --help
#
# WHAT IT CHECKS (no Docker, no real clock)
#     - --help / -h exit 0 with non-empty output
#     - an unknown option is rejected without ever invoking docker
#     - a non-integer DEV_UP_TIMEOUT is rejected, with a clear error
#       message, before docker is touched at all - a PATH-shadowed mock
#       `docker` proves this: if the real script ever called docker, the
#       mock would leave a marker file, which this test checks for
#     - same for a negative DEV_UP_TIMEOUT
#     - with a controllable mock `docker` (reports a fixed health status)
#       and a mock `sleep` (logs its argument instead of actually
#       sleeping): the healthy path succeeds and never sleeps, the
#       unhealthy path fails immediately with the logs hint and never
#       sleeps, and - this is the regression guard for the
#       DEV_UP_TIMEOUT-overshoot fix - a postgres stuck at "starting"
#       forever with DEV_UP_TIMEOUT=5 logs sleeps summing to EXACTLY 5s
#       (2+2+1), not 6s+ as the loop used to overshoot by up to one full
#       poll interval. None of this depends on wall-clock time: the mock
#       `sleep` returns instantly, so the assertion is on the logged
#       sleep durations, not on how long the test took to run.
#     - Task 3's test-database step, fully mocked (a mock `docker`
#       answers the "does it exist" check and logs any `createdb` call; a
#       mock `pnpm` logs its arguments and DATABASE_URL instead of running
#       anything real): with no apps/api/node_modules/@prisma/client,
#       dev-up skips the step entirely and never invokes pnpm; with it
#       present and a .env providing DATABASE_URL_TEST, dev-up creates the
#       test database only when the mocked check says it's missing, and
#       always runs `prisma migrate deploy` afterwards with DATABASE_URL
#       set to DATABASE_URL_TEST's value (never the real DATABASE_URL).
#
# WHAT IT CHECKS (only if Docker is available, reachable, and this repo's
# own compose project has no containers running yet - skipped, not failed,
# otherwise, so this never interferes with or tears down a developer's
# own running dev stack)
#     - the REAL bin/dev-up, run for real against this repo's
#       compose.yaml, brings postgres up and reports it healthy
#       (containers are brought back down again afterwards)
#
# EXIT STATUS
#     0   all assertions passed
#     1   a test setup problem or assertion failure (message says which)
#
# This is run as part of `pnpm test:scripts` (see package.json), or
# directly as shown above.

set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH='' cd -- "$script_dir/.." && pwd)
real_dev_up="$repo_root/bin/dev-up"

print_help() {
    cat <<'EOF'
dev-up.test.sh - automated tests for bin/dev-up

USAGE
    bin/dev-up.test.sh
    bin/dev-up.test.sh --help

WHAT IT DOES
    Runs a copy of bin/dev-up with PATH-shadowed `docker`/`sleep`/`pnpm`
    mocks and asserts help output, unknown-option rejection, DEV_UP_TIMEOUT
    validation, the healthy/unhealthy paths, the timeout-overshoot
    regression guard, and Task 3's test-database creation/migration step
    all happen without ever touching real Docker, a real clock, or a real
    pnpm/prisma command. If Docker is available, reachable, and this repo's own
    compose project has no containers running yet, it also runs the REAL
    bin/dev-up once, for real, against this repo's compose.yaml (bringing
    postgres/mailpit up and back down) and asserts it reports postgres
    healthy; that part is skipped, not failed, otherwise. See the
    top-of-file comment for the full list.

EXIT STATUS
    0   all assertions passed
    1   a test setup problem or assertion failure (message says which)
EOF
}

for arg in "$@"; do
    case "$arg" in
        -h|--help)
            print_help
            exit 0
            ;;
        *)
            echo "dev-up.test.sh: unknown option: $arg" >&2
            echo "Run 'bin/dev-up.test.sh --help' for usage." >&2
            exit 1
            ;;
    esac
done

if [ ! -x "$real_dev_up" ]; then
    echo "dev-up.test.sh: cannot find executable $real_dev_up" >&2
    exit 1
fi

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

workdir=$(mktemp -d "${TMPDIR:-/tmp}/dgta-dev-up-test.XXXXXX")
cleanup() { rm -rf "$workdir"; }
trap cleanup EXIT INT TERM

mkdir -p "$workdir/bin"
cp "$real_dev_up" "$workdir/bin/dev-up"
chmod +x "$workdir/bin/dev-up"
sut="$workdir/bin/dev-up"

# A `docker` mock that must NEVER be invoked by the pure-logic test cases
# below - if it is, it leaves a marker file and fails loudly, and the
# corresponding assertion checks for that marker's absence.
mock_bin="$workdir/mockbin"
mkdir -p "$mock_bin"
docker_called_marker="$workdir/docker-called"
cat >"$mock_bin/docker" <<EOF
#!/bin/sh
echo "MOCK docker invoked with: \$*" >&2
: >"$docker_called_marker"
exit 1
EOF
chmod +x "$mock_bin/docker"

# --- (a) --help / -h exit 0 with non-empty output ---

help_output=$("$sut" --help) || fail "--help exited non-zero"
[ -n "$help_output" ] || fail "--help produced no output"

help_output_short=$("$sut" -h) || fail "-h exited non-zero"
[ -n "$help_output_short" ] || fail "-h produced no output"

# --- unknown option rejected, docker never touched ---

rm -f "$docker_called_marker"
if PATH="$mock_bin:$PATH" "$sut" --bogus >"$workdir/out-bogus.txt" 2>&1; then
    fail "unknown option --bogus was accepted (expected non-zero exit)"
fi
grep -qi "unknown option" "$workdir/out-bogus.txt" \
    || fail "unknown-option error message missing expected text: $(cat "$workdir/out-bogus.txt")"
[ -f "$docker_called_marker" ] && fail "docker was invoked for an unknown-option run (mock marker found)"

# --- (b) non-integer DEV_UP_TIMEOUT rejected before docker is touched ---

rm -f "$docker_called_marker"
if DEV_UP_TIMEOUT=notanumber PATH="$mock_bin:$PATH" "$sut" >"$workdir/out-badtimeout.txt" 2>&1; then
    fail "DEV_UP_TIMEOUT=notanumber was accepted (expected non-zero exit)"
fi
grep -qi "DEV_UP_TIMEOUT must be a positive integer" "$workdir/out-badtimeout.txt" \
    || fail "bad-timeout error message missing expected text: $(cat "$workdir/out-badtimeout.txt")"
[ -f "$docker_called_marker" ] \
    && fail "docker was invoked despite an invalid DEV_UP_TIMEOUT (mock marker found) - validation must happen first"

# Same check for a negative number.
rm -f "$docker_called_marker"
if DEV_UP_TIMEOUT=-5 PATH="$mock_bin:$PATH" "$sut" >"$workdir/out-negtimeout.txt" 2>&1; then
    fail "DEV_UP_TIMEOUT=-5 was accepted (expected non-zero exit)"
fi
grep -qi "DEV_UP_TIMEOUT must be a positive integer" "$workdir/out-negtimeout.txt" \
    || fail "negative-timeout error message missing expected text: $(cat "$workdir/out-negtimeout.txt")"
[ -f "$docker_called_marker" ] \
    && fail "docker was invoked despite a negative DEV_UP_TIMEOUT (mock marker found) - validation must happen first"

# --- loop-path assertions via a controllable, clock-free docker+sleep mock ---
# This `docker` mock reports a health status controlled by
# DGTA_MOCK_DOCKER_STATUS for `compose ps --format ...` calls, and
# succeeds instantly for `compose up -d ...`. This `sleep` mock logs its
# argument to a file instead of actually sleeping, so these assertions
# run instantly and never depend on real Docker or a real clock.

mock_loop_bin="$workdir/mockloopbin"
mkdir -p "$mock_loop_bin"

# Task 3: once postgres is healthy, dev-up also runs `docker compose exec
# ... psql` (to check whether the test database already exists) and
# `docker compose exec ... createdb` (to create it if not) - this mock
# docker answers the psql existence check via DGTA_MOCK_DB_EXISTS, and
# logs any createdb invocation to createdb_log so tests can assert whether
# it was called.
createdb_log="$workdir/createdb-calls.log"
cat >"$mock_loop_bin/docker" <<EOF
#!/bin/sh
case "\$*" in
    "compose up -d postgres mailpit")
        exit 0
        ;;
    *"compose ps --format "*)
        echo "\${DGTA_MOCK_DOCKER_STATUS:-unknown}"
        exit 0
        ;;
    *"compose exec -T postgres psql -U dgta -d postgres -tAc"*)
        if [ "\${DGTA_MOCK_DB_EXISTS:-0}" = "1" ]; then
            echo "1"
        fi
        exit 0
        ;;
    *"compose exec -T postgres createdb -U dgta"*)
        echo "\$*" >>"$createdb_log"
        exit 0
        ;;
    *)
        exit 0
        ;;
esac
EOF
chmod +x "$mock_loop_bin/docker"

sleep_log="$workdir/sleep.log"
cat >"$mock_loop_bin/sleep" <<EOF
#!/bin/sh
echo "\$1" >>"$sleep_log"
exit 0
EOF
chmod +x "$mock_loop_bin/sleep"

# Task 3: dev-up applies Prisma migrations to the test database via
# `pnpm --filter @dgta/api exec prisma migrate deploy`, but only when
# apps/api/node_modules/@prisma/client exists. This mock pnpm logs its
# full argument list plus the DATABASE_URL it was invoked with, so tests
# can assert both whether it was called and what it was called with -
# without ever running a real pnpm/prisma command.
pnpm_log="$workdir/pnpm-calls.log"
cat >"$mock_loop_bin/pnpm" <<EOF
#!/bin/sh
echo "ARGS=[\$*] DATABASE_URL=[\$DATABASE_URL]" >>"$pnpm_log"
exit 0
EOF
chmod +x "$mock_loop_bin/pnpm"

# healthy: reports success immediately, never sleeps. This workdir has no
# apps/api/node_modules/@prisma/client, so it must also take the
# skip-test-db-migration branch and never invoke pnpm.
: >"$sleep_log"
: >"$pnpm_log"
if ! (DGTA_MOCK_DOCKER_STATUS=healthy PATH="$mock_loop_bin:$PATH" "$sut") >"$workdir/out-healthy.txt" 2>&1; then
    fail "mocked healthy run exited non-zero: $(cat "$workdir/out-healthy.txt")"
fi
grep -q "postgres is healthy." "$workdir/out-healthy.txt" || fail "mocked healthy run did not report postgres healthy"
[ -s "$sleep_log" ] && fail "mocked healthy run slept at least once (expected immediate success, no sleep)"
grep -q "Skipping test-database migration" "$workdir/out-healthy.txt" \
    || fail "mocked healthy run (no apps/api/node_modules) did not print the skip-migration message: $(cat "$workdir/out-healthy.txt")"
[ -s "$pnpm_log" ] && fail "mocked healthy run (no apps/api/node_modules) invoked pnpm (log: $(cat "$pnpm_log")) - it should have skipped the migration entirely"

# unhealthy: fails immediately with the logs hint, never sleeps.
: >"$sleep_log"
if (DGTA_MOCK_DOCKER_STATUS=unhealthy PATH="$mock_loop_bin:$PATH" "$sut") >"$workdir/out-unhealthy.txt" 2>&1; then
    fail "mocked unhealthy run succeeded (expected non-zero exit)"
fi
grep -qi "postgres reported unhealthy" "$workdir/out-unhealthy.txt" || fail "mocked unhealthy run missing expected message"
grep -q "docker compose logs postgres" "$workdir/out-unhealthy.txt" || fail "mocked unhealthy run missing logs hint"
[ -s "$sleep_log" ] && fail "mocked unhealthy run slept at least once (expected immediate failure, no sleep)"

# Timeout/overshoot regression guard: with postgres stuck at "starting"
# forever, DEV_UP_TIMEOUT=5 and the script's 2s poll interval must report
# a timeout after logged sleeps summing to EXACTLY 5s (2+2+1), not 6s+ as
# the loop used to overshoot by sleeping the full interval before
# re-checking elapsed time. Since the mock `sleep` never actually waits,
# this assertion is on logged durations, not on how long the test takes.
: >"$sleep_log"
if (DGTA_MOCK_DOCKER_STATUS=starting DEV_UP_TIMEOUT=5 PATH="$mock_loop_bin:$PATH" "$sut") >"$workdir/out-timeout.txt" 2>&1; then
    fail "mocked perpetual-starting run succeeded (expected a timeout)"
fi
grep -qi "timed out" "$workdir/out-timeout.txt" || fail "mocked timeout run missing expected 'timed out' message"
[ -s "$sleep_log" ] || fail "mocked timeout run never slept - test setup is broken"
slept_total=$(awk '{ sum += $1 } END { print sum }' "$sleep_log")
[ "$slept_total" -eq 5 ] \
    || fail "mocked timeout run's logged sleeps summed to ${slept_total}s, want exactly 5s (DEV_UP_TIMEOUT) - the poll loop is overshooting the deadline"

# --- test-database creation/migration (Task 3), fully mocked ---
# With apps/api/node_modules/@prisma/client present and a .env providing
# DATABASE_URL_TEST, dev-up must: create the test database only when the
# mocked existence check says it's missing, and always invoke pnpm's
# `prisma migrate deploy` afterwards with DATABASE_URL set to
# DATABASE_URL_TEST's value from .env (never the real dev DATABASE_URL).

mkdir -p "$workdir/apps/api/node_modules/@prisma/client"
cat >"$workdir/.env" <<'EOF'
DATABASE_URL=postgresql://dgta:dgta@localhost:55432/dgta_ai_service
DATABASE_URL_TEST=postgresql://dgta:dgta@localhost:55432/dgta_ai_service_test
EOF

# (a) test database does not exist yet: createdb must be called.
: >"$sleep_log"
: >"$pnpm_log"
: >"$createdb_log"
if ! (DGTA_MOCK_DOCKER_STATUS=healthy DGTA_MOCK_DB_EXISTS=0 PATH="$mock_loop_bin:$PATH" "$sut") \
    >"$workdir/out-testdb-missing.txt" 2>&1; then
    fail "mocked run (test db missing) exited non-zero: $(cat "$workdir/out-testdb-missing.txt")"
fi
grep -q "Created database: dgta_ai_service_test" "$workdir/out-testdb-missing.txt" \
    || fail "mocked run (test db missing) did not report creating the database: $(cat "$workdir/out-testdb-missing.txt")"
[ -s "$createdb_log" ] || fail "mocked run (test db missing) never invoked createdb"
grep -q "ARGS=\[--filter @dgta/api exec prisma migrate deploy\] DATABASE_URL=\[postgresql://dgta:dgta@localhost:55432/dgta_ai_service_test\]" \
    "$pnpm_log" \
    || fail "mocked run (test db missing) did not invoke pnpm migrate deploy with DATABASE_URL_TEST's value: $(cat "$pnpm_log")"

# (b) test database already exists: createdb must NOT be called, but
# migrate deploy must still run (it's idempotent - a no-op if already
# applied).
: >"$sleep_log"
: >"$pnpm_log"
: >"$createdb_log"
if ! (DGTA_MOCK_DOCKER_STATUS=healthy DGTA_MOCK_DB_EXISTS=1 PATH="$mock_loop_bin:$PATH" "$sut") \
    >"$workdir/out-testdb-exists.txt" 2>&1; then
    fail "mocked run (test db exists) exited non-zero: $(cat "$workdir/out-testdb-exists.txt")"
fi
grep -q "Database already exists: dgta_ai_service_test" "$workdir/out-testdb-exists.txt" \
    || fail "mocked run (test db exists) did not report the database already existing: $(cat "$workdir/out-testdb-exists.txt")"
[ -s "$createdb_log" ] && fail "mocked run (test db exists) invoked createdb (log: $(cat "$createdb_log")) - it should have skipped creation"
[ -s "$pnpm_log" ] || fail "mocked run (test db exists) never invoked pnpm migrate deploy"

rm -f "$workdir/.env"
rm -rf "$workdir/apps"

# --- optional: one real end-to-end check against actual Docker ---
# Skipped (not failed) when Docker isn't available/reachable, OR when this
# repo's own compose project already has containers (e.g. a developer's own
# dev stack is running) - this block starts and tears down containers for
# real and must never interfere with, or destroy, someone else's stack.
#
# Task 3 fix: compose.yaml has no `container_name:` (removed so fixed names
# don't collide across this repo's git worktrees - see commit d32ac94), so
# container names are derived from the checkout directory
# (e.g. "foundation-vertical-slice-postgres-1", not "dgta-ai-service-...").
# A name-substring filter can no longer identify "this repo's stack", so
# this instead asks compose itself, scoped to the project this directory's
# compose.yaml maps to (whatever that project's name is) - robust across
# every worktree, unlike the old `--filter name=dgta-ai-service-` guard.
if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
    echo "dev-up.test.sh: Docker not available/reachable - skipping the optional real end-to-end check."
elif [ -n "$(cd "$repo_root" && docker compose ps -aq 2>/dev/null)" ]; then
    echo "dev-up.test.sh: this repo's compose project already has containers (another stack may be running) - skipping the optional real end-to-end check to avoid interfering with it."
else
    echo "dev-up.test.sh: Docker is available - running one real end-to-end success-path check..."
    real_ok=1
    if ! (cd "$repo_root" && DEV_UP_TIMEOUT=30 "$real_dev_up") >"$workdir/out-real-success.txt" 2>&1; then
        real_ok=0
    fi
    (cd "$repo_root" && docker compose down) >/dev/null 2>&1 || true
    [ "$real_ok" -eq 1 ] || fail "real dev-up run against Docker failed: $(cat "$workdir/out-real-success.txt")"
    grep -q "postgres is healthy." "$workdir/out-real-success.txt" \
        || fail "real dev-up run did not report postgres healthy: $(cat "$workdir/out-real-success.txt")"
    # Task 3: dev-up also ensures the test database exists and migrates it.
    # The mocked tests above already prove the create/skip and
    # pnpm-invocation logic in isolation; this just confirms the real run
    # actually reached a successful outcome for both steps (whichever
    # branch applied in this checkout), not merely that it printed the
    # opening "Ensuring..." line before possibly failing silently after.
    grep -Eq "Created database: dgta_ai_service_test|Database already exists: dgta_ai_service_test" \
        "$workdir/out-real-success.txt" \
        || fail "real dev-up run did not report a definitive test-database create/exists outcome: $(cat "$workdir/out-real-success.txt")"
    grep -Eq "successfully applied|No pending migrations|apps/api/node_modules/@prisma/client not found" \
        "$workdir/out-real-success.txt" \
        || fail "real dev-up run did not report a definitive test-database migration outcome: $(cat "$workdir/out-real-success.txt")"
fi

echo "dev-up.test.sh: all assertions passed."
