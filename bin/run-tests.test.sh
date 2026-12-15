#!/bin/sh
# run-tests.test.sh - automated tests for bin/run-tests.
#
# Runs a copy of the real bin/run-tests in a scratch temp directory, next to
# a logging mock `dev-up` (so no real Docker/Postgres is ever touched) and a
# PATH-shadowed logging mock `pnpm` (so no real install/build/test ever
# runs) - no shell-testing framework/dependency is used.
#
# USAGE
#     bin/run-tests.test.sh
#     bin/run-tests.test.sh --help
#
# WHAT IT CHECKS
#     - --help / -h exit 0 with non-empty output
#     - an unknown option is rejected, without ever invoking dev-up/pnpm
#     - a missing .env is rejected with a clear message, without ever
#       invoking dev-up/pnpm
#     - a .env present but missing DATABASE_URL_TEST is rejected with a
#       message naming that exact variable, without ever invoking pnpm
#     - a valid .env: dev-up runs, then `pnpm --filter @dgta/shared build`,
#       then `pnpm -r test` - in that exact order
#     - arguments after "--" are forwarded verbatim to `pnpm -r test --`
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
real_run_tests="$repo_root/bin/run-tests"

print_help() {
    cat <<'EOF'
run-tests.test.sh - automated tests for bin/run-tests

USAGE
    bin/run-tests.test.sh
    bin/run-tests.test.sh --help

WHAT IT CHECKS
    See the top-of-file comment for the full list (help output, unknown
    option rejection, missing .env / DATABASE_URL_TEST rejection, call
    order of dev-up and pnpm, and "--" argument passthrough).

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
            echo "run-tests.test.sh: unknown option: $arg" >&2
            echo "Run 'bin/run-tests.test.sh --help' for usage." >&2
            exit 1
            ;;
    esac
done

if [ ! -x "$real_run_tests" ]; then
    echo "run-tests.test.sh: cannot find executable $real_run_tests" >&2
    exit 1
fi

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

workdir=$(mktemp -d "${TMPDIR:-/tmp}/dgta-run-tests-test.XXXXXX")
cleanup() { rm -rf "$workdir"; }
trap cleanup EXIT INT TERM

mkdir -p "$workdir/bin" "$workdir/mockbin"
cp "$real_run_tests" "$workdir/bin/run-tests"
chmod +x "$workdir/bin/run-tests"
sut="$workdir/bin/run-tests"
call_log="$workdir/calls.log"

# Mock dev-up: lives next to the copied run-tests, so `"$script_dir/dev-up"`
# resolves to this instead of the real one. Just logs that it ran.
cat >"$workdir/bin/dev-up" <<EOF
#!/bin/sh
echo "dev-up" >> "$call_log"
EOF
chmod +x "$workdir/bin/dev-up"

# Mock pnpm: PATH-shadowed (ahead of the real one), logs its full argument
# list as one line per invocation.
cat >"$workdir/mockbin/pnpm" <<EOF
#!/bin/sh
echo "pnpm \$*" >> "$call_log"
EOF
chmod +x "$workdir/mockbin/pnpm"
PATH="$workdir/mockbin:$PATH"
export PATH

# --- (a) --help / -h exit 0 with non-empty output ---

help_output=$("$sut" --help) || fail "--help exited non-zero"
[ -n "$help_output" ] || fail "--help produced no output"

help_output_short=$("$sut" -h) || fail "-h exited non-zero"
[ -n "$help_output_short" ] || fail "-h produced no output"

# --- (b) unknown option is rejected, without invoking dev-up/pnpm ---

rm -f "$call_log"
if (cd "$workdir" && ./bin/run-tests --bogus >"$workdir/out-bogus.txt" 2>&1); then
    fail "unknown option --bogus was accepted (expected non-zero exit)"
fi
grep -qi "unknown option" "$workdir/out-bogus.txt" \
    || fail "unknown-option rejection message missing 'unknown option': $(cat "$workdir/out-bogus.txt")"
[ ! -f "$call_log" ] || fail "unknown option still invoked dev-up/pnpm: $(cat "$call_log")"

# --- (c) missing .env is rejected, without invoking dev-up/pnpm ---

rm -f "$call_log" "$workdir/.env"
if (cd "$workdir" && ./bin/run-tests >"$workdir/out-noenv.txt" 2>&1); then
    fail "missing .env was accepted (expected non-zero exit)"
fi
grep -qi "\.env" "$workdir/out-noenv.txt" \
    || fail "missing-.env message doesn't mention .env: $(cat "$workdir/out-noenv.txt")"
[ ! -f "$call_log" ] || fail "missing .env still invoked dev-up/pnpm: $(cat "$call_log")"

# --- (d) .env without DATABASE_URL_TEST is rejected, without invoking pnpm ---

rm -f "$call_log"
printf 'NODE_ENV=development\n' > "$workdir/.env"
if (cd "$workdir" && ./bin/run-tests >"$workdir/out-novar.txt" 2>&1); then
    fail "missing DATABASE_URL_TEST was accepted (expected non-zero exit)"
fi
grep -q "DATABASE_URL_TEST" "$workdir/out-novar.txt" \
    || fail "missing-DATABASE_URL_TEST message doesn't name the variable: $(cat "$workdir/out-novar.txt")"
if [ -f "$call_log" ] && grep -q "^pnpm " "$call_log"; then
    fail "missing DATABASE_URL_TEST still invoked pnpm: $(cat "$call_log")"
fi

# --- (e) valid .env: dev-up, then shared build, then test - in that order ---

rm -f "$call_log"
printf 'DATABASE_URL_TEST=postgresql://dgta:dgta@localhost:55432/dgta_ai_service_test\n' > "$workdir/.env"
(cd "$workdir" && ./bin/run-tests >"$workdir/out-ok.txt" 2>&1) \
    || fail "valid .env run exited non-zero: $(cat "$workdir/out-ok.txt")"

[ -f "$call_log" ] || fail "valid .env run never invoked dev-up/pnpm"
line1=$(sed -n '1p' "$call_log")
line2=$(sed -n '2p' "$call_log")
line3=$(sed -n '3p' "$call_log")
[ "$line1" = "dev-up" ] || fail "expected dev-up first, got: $line1"
[ "$line2" = "pnpm --filter @dgta/shared build" ] || fail "expected shared build second, got: $line2"
[ "$line3" = "pnpm -r test" ] || fail "expected 'pnpm -r test' third, got: $line3"

# --- (f) arguments after "--" are forwarded verbatim to `pnpm -r test --` ---

rm -f "$call_log"
(cd "$workdir" && ./bin/run-tests -- src/modules/foo.test.ts >"$workdir/out-pass.txt" 2>&1) \
    || fail "passthrough-args run exited non-zero: $(cat "$workdir/out-pass.txt")"
last_line=$(tail -1 "$call_log")
[ "$last_line" = "pnpm -r test -- src/modules/foo.test.ts" ] \
    || fail "expected passthrough args forwarded, got: $last_line"

echo "run-tests.test.sh: all assertions passed."
