#!/bin/sh
# run-e2e.test.sh - automated tests for bin/run-e2e.
#
# Runs a copy of the real bin/run-e2e in a scratch temp directory, next to
# a logging mock `dev-up` and a PATH-shadowed logging mock `pnpm` (so no
# real Docker/Postgres/browser/test ever runs) - no shell-testing
# framework/dependency is used.
#
# USAGE
#     bin/run-e2e.test.sh
#     bin/run-e2e.test.sh --help
#
# WHAT IT CHECKS
#     - --help / -h exit 0 with non-empty output
#     - an unknown option is rejected, without ever invoking dev-up/pnpm
#     - a missing .env is rejected with a clear message, without ever
#       invoking dev-up/pnpm
#     - a .env present but missing DATABASE_URL_TEST is rejected with a
#       message naming that exact variable, without ever invoking pnpm
#     - missing apps/api/node_modules/@prisma/client is rejected with a
#       clear "run pnpm install" message, without reaching the browser
#       install check or the e2e run itself
#     - a fully-set-up scratch dir: dev-up, then migrate+seed the main DB,
#       then (no cached browser) `playwright install chromium`, then shared
#       build, then `test:e2e` - in that exact order
#     - with a fake cached Chromium directory present, the install step is
#       skipped entirely
#     - arguments after "--" are forwarded verbatim to `test:e2e --`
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
real_run_e2e="$repo_root/bin/run-e2e"

print_help() {
    cat <<'EOF'
run-e2e.test.sh - automated tests for bin/run-e2e

USAGE
    bin/run-e2e.test.sh
    bin/run-e2e.test.sh --help

WHAT IT CHECKS
    See the top-of-file comment for the full list (help output, unknown
    option rejection, missing .env / DATABASE_URL_TEST / @prisma/client
    rejection, call order, browser-install skip-if-cached, and "--"
    argument passthrough).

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
            echo "run-e2e.test.sh: unknown option: $arg" >&2
            echo "Run 'bin/run-e2e.test.sh --help' for usage." >&2
            exit 1
            ;;
    esac
done

if [ ! -x "$real_run_e2e" ]; then
    echo "run-e2e.test.sh: cannot find executable $real_run_e2e" >&2
    exit 1
fi

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

workdir=$(mktemp -d "${TMPDIR:-/tmp}/dgta-run-e2e-test.XXXXXX")
cleanup() { rm -rf "$workdir"; }
trap cleanup EXIT INT TERM

mkdir -p "$workdir/bin" "$workdir/mockbin" "$workdir/apps/api/node_modules/@prisma/client" "$workdir/apps/web/node_modules/.cache/ms-playwright"
cp "$real_run_e2e" "$workdir/bin/run-e2e"
chmod +x "$workdir/bin/run-e2e"
call_log="$workdir/calls.log"

cat >"$workdir/bin/dev-up" <<EOF
#!/bin/sh
echo "dev-up" >> "$call_log"
EOF
chmod +x "$workdir/bin/dev-up"

cat >"$workdir/mockbin/pnpm" <<EOF
#!/bin/sh
echo "pnpm \$*" >> "$call_log"
EOF
chmod +x "$workdir/mockbin/pnpm"
PATH="$workdir/mockbin:$PATH"
export PATH

valid_env() {
    printf 'DATABASE_URL_TEST=postgresql://dgta:dgta@localhost:55432/dgta_ai_service_test\n' > "$workdir/.env"
}

# --- (a) --help / -h exit 0 with non-empty output ---

help_output=$("$workdir/bin/run-e2e" --help) || fail "--help exited non-zero"
[ -n "$help_output" ] || fail "--help produced no output"

help_output_short=$("$workdir/bin/run-e2e" -h) || fail "-h exited non-zero"
[ -n "$help_output_short" ] || fail "-h produced no output"

# --- (b) unknown option is rejected, without invoking dev-up/pnpm ---

rm -f "$call_log"
if (cd "$workdir" && ./bin/run-e2e --bogus >"$workdir/out-bogus.txt" 2>&1); then
    fail "unknown option --bogus was accepted (expected non-zero exit)"
fi
grep -qi "unknown option" "$workdir/out-bogus.txt" \
    || fail "unknown-option rejection message missing 'unknown option': $(cat "$workdir/out-bogus.txt")"
[ ! -f "$call_log" ] || fail "unknown option still invoked dev-up/pnpm: $(cat "$call_log")"

# --- (c) missing .env is rejected, without invoking dev-up/pnpm ---

rm -f "$call_log" "$workdir/.env"
if (cd "$workdir" && ./bin/run-e2e >"$workdir/out-noenv.txt" 2>&1); then
    fail "missing .env was accepted (expected non-zero exit)"
fi
grep -qi "\.env" "$workdir/out-noenv.txt" \
    || fail "missing-.env message doesn't mention .env: $(cat "$workdir/out-noenv.txt")"
[ ! -f "$call_log" ] || fail "missing .env still invoked dev-up/pnpm: $(cat "$call_log")"

# --- (d) .env without DATABASE_URL_TEST is rejected, without invoking pnpm ---

rm -f "$call_log"
printf 'NODE_ENV=development\n' > "$workdir/.env"
if (cd "$workdir" && ./bin/run-e2e >"$workdir/out-novar.txt" 2>&1); then
    fail "missing DATABASE_URL_TEST was accepted (expected non-zero exit)"
fi
grep -q "DATABASE_URL_TEST" "$workdir/out-novar.txt" \
    || fail "missing-DATABASE_URL_TEST message doesn't name the variable: $(cat "$workdir/out-novar.txt")"
if [ -f "$call_log" ] && grep -q "^pnpm " "$call_log"; then
    fail "missing DATABASE_URL_TEST still invoked pnpm: $(cat "$call_log")"
fi

# --- (e) missing @prisma/client is rejected before the browser/e2e steps ---

rm -f "$call_log"
valid_env
rm -rf "$workdir/apps/api/node_modules/@prisma/client"
if (cd "$workdir" && ./bin/run-e2e >"$workdir/out-noprisma.txt" 2>&1); then
    fail "missing @prisma/client was accepted (expected non-zero exit)"
fi
grep -qi "pnpm install" "$workdir/out-noprisma.txt" \
    || fail "missing-@prisma/client message doesn't mention 'pnpm install': $(cat "$workdir/out-noprisma.txt")"
if [ -f "$call_log" ] && grep -qv "^dev-up$" "$call_log"; then
    fail "missing @prisma/client still invoked pnpm beyond dev-up: $(cat "$call_log")"
fi
mkdir -p "$workdir/apps/api/node_modules/@prisma/client"

# --- (f) full run with no cached browser: correct call order, install runs ---

rm -f "$call_log"
valid_env
(cd "$workdir" && HOME="$workdir/fake-home" ./bin/run-e2e >"$workdir/out-ok.txt" 2>&1) \
    || fail "full run exited non-zero: $(cat "$workdir/out-ok.txt")"

[ -f "$call_log" ] || fail "full run never invoked dev-up/pnpm"
line1=$(sed -n '1p' "$call_log")
line2=$(sed -n '2p' "$call_log")
line3=$(sed -n '3p' "$call_log")
line4=$(sed -n '4p' "$call_log")
line5=$(sed -n '5p' "$call_log")
[ "$line1" = "dev-up" ] || fail "expected dev-up 1st, got: $line1"
[ "$line2" = "pnpm --filter @dgta/api exec prisma migrate deploy" ] || fail "expected migrate 2nd, got: $line2"
[ "$line3" = "pnpm --filter @dgta/api exec tsx prisma/seed.ts" ] || fail "expected seed 3rd, got: $line3"
[ "$line4" = "pnpm --filter @dgta/web exec playwright install chromium" ] \
    || fail "expected browser install 4th (no cache present), got: $line4"
[ "$line5" = "pnpm --filter @dgta/shared build" ] || fail "expected shared build 5th, got: $line5"
tail -1 "$call_log" | grep -q "^pnpm --filter @dgta/web test:e2e$" \
    || fail "expected test:e2e last, got: $(tail -1 "$call_log")"

# --- (g) a cached Chromium dir skips the install step entirely ---

rm -f "$call_log"
valid_env
mkdir -p "$workdir/apps/web/node_modules/.cache/ms-playwright/chromium-1234"
(cd "$workdir" && HOME="$workdir/fake-home" ./bin/run-e2e >"$workdir/out-cached.txt" 2>&1) \
    || fail "cached-browser run exited non-zero: $(cat "$workdir/out-cached.txt")"
if grep -q "playwright install" "$call_log"; then
    fail "browser install ran despite a cached Chromium dir: $(cat "$call_log")"
fi
grep -qi "already installed" "$workdir/out-cached.txt" \
    || fail "cached-browser run didn't report skipping the install: $(cat "$workdir/out-cached.txt")"

# --- (h) arguments after "--" are forwarded verbatim to `test:e2e --` ---

rm -f "$call_log"
valid_env
(cd "$workdir" && HOME="$workdir/fake-home" ./bin/run-e2e -- --headed >"$workdir/out-pass.txt" 2>&1) \
    || fail "passthrough-args run exited non-zero: $(cat "$workdir/out-pass.txt")"
last_line=$(tail -1 "$call_log")
[ "$last_line" = "pnpm --filter @dgta/web test:e2e -- --headed" ] \
    || fail "expected passthrough args forwarded, got: $last_line"

echo "run-e2e.test.sh: all assertions passed."
