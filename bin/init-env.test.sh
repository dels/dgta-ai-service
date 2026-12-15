#!/bin/sh
# init-env.test.sh - automated tests for bin/init-env.
#
# Runs the real bin/init-env against a scratch temp directory (never this
# repo's own .env/.env.example are touched) and asserts its behavior with
# plain assertions - no shell-testing framework/dependency is used.
#
# USAGE
#     bin/init-env.test.sh
#     bin/init-env.test.sh --help
#
# WHAT IT CHECKS
#     - --help / -h exit 0 with non-empty output
#     - an unknown option is rejected (non-zero exit)
#     - a fresh run with no .env writes one with a 64-hex-char
#       SESSION_SECRET, and defaults for INITIAL_ADMIN_EMAIL / SMTP_FROM
#     - a second run without --force refuses and leaves the existing .env
#       byte-for-byte untouched
#     - a --force run with piped custom answers substitutes them, and
#       regenerates SESSION_SECRET
#     - EOF (no input at all) falls back to defaults instead of crashing
#     - input with no trailing newline on the final answer is accepted
#       (both are regressions this script guards against - fixed in
#       commit 3518c90)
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
real_init_env="$repo_root/bin/init-env"
real_env_example="$repo_root/.env.example"

print_help() {
    cat <<'EOF'
init-env.test.sh - automated tests for bin/init-env

USAGE
    bin/init-env.test.sh
    bin/init-env.test.sh --help

WHAT IT DOES
    Copies bin/init-env and .env.example into a scratch temp directory (so
    the real repo's .env/.env.example are never read from or written to)
    and runs the copy, asserting help output, overwrite refusal, --force
    substitution, SESSION_SECRET generation, and EOF/no-trailing-newline
    input handling. See the top-of-file comment for the full list.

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
            echo "init-env.test.sh: unknown option: $arg" >&2
            echo "Run 'bin/init-env.test.sh --help' for usage." >&2
            exit 1
            ;;
    esac
done

if [ ! -x "$real_init_env" ]; then
    echo "init-env.test.sh: cannot find executable $real_init_env" >&2
    exit 1
fi
if [ ! -f "$real_env_example" ]; then
    echo "init-env.test.sh: cannot find $real_env_example" >&2
    exit 1
fi

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

workdir=$(mktemp -d "${TMPDIR:-/tmp}/dgta-init-env-test.XXXXXX")
cleanup() { rm -rf "$workdir"; }
trap cleanup EXIT INT TERM

mkdir -p "$workdir/bin"
cp "$real_init_env" "$workdir/bin/init-env"
chmod +x "$workdir/bin/init-env"
cp "$real_env_example" "$workdir/.env.example"

sut="$workdir/bin/init-env"
env_file="$workdir/.env"

# field <name> <file> - print the value of NAME= in FILE (first match).
field() {
    awk -F= -v key="$1" '$0 ~ "^" key "=" { sub("^" key "=", ""); print; exit }' "$2"
}

# is_hex64 <value> - true if value is exactly 64 lowercase hex characters.
is_hex64() {
    printf '%s' "$1" | awk '{ if (length($0) == 64 && $0 ~ /^[0-9a-f]+$/) { exit 0 } else { exit 1 } }'
}

default_admin_email=$(field INITIAL_ADMIN_EMAIL "$workdir/.env.example")
default_smtp_from=$(field SMTP_FROM "$workdir/.env.example")

# --- (a) --help / -h exit 0 with non-empty output ---

help_output=$("$sut" --help) || fail "--help exited non-zero"
[ -n "$help_output" ] || fail "--help produced no output"

help_output_short=$("$sut" -h) || fail "-h exited non-zero"
[ -n "$help_output_short" ] || fail "-h produced no output"

# --- unknown option is rejected ---

if "$sut" --bogus >"$workdir/out-bogus.txt" 2>&1; then
    fail "unknown option --bogus was accepted (expected non-zero exit)"
fi
grep -qi "unknown option" "$workdir/out-bogus.txt" \
    || fail "unknown-option error message missing expected text: $(cat "$workdir/out-bogus.txt")"

# --- (b) fresh run, no .env present, blank answers -> .env.example defaults ---

rm -f "$env_file"
printf '\n\n' | "$sut" >"$workdir/out-fresh.txt" 2>&1 \
    || fail "fresh run with default answers exited non-zero: $(cat "$workdir/out-fresh.txt")"
[ -f "$env_file" ] || fail "fresh run did not create .env"

secret=$(field SESSION_SECRET "$env_file")
is_hex64 "$secret" || fail "SESSION_SECRET is not 64 hex chars: '$secret'"

admin_email=$(field INITIAL_ADMIN_EMAIL "$env_file")
[ "$admin_email" = "$default_admin_email" ] \
    || fail "default admin email not applied: got '$admin_email', want '$default_admin_email'"

smtp_from=$(field SMTP_FROM "$env_file")
[ "$smtp_from" = "$default_smtp_from" ] \
    || fail "default SMTP_FROM not applied: got '$smtp_from', want '$default_smtp_from'"

# --- (c) second run without --force refuses and leaves .env untouched ---

before_checksum=$(cksum "$env_file")
if printf '\n\n' | "$sut" >"$workdir/out-refuse.txt" 2>&1; then
    fail "second run without --force succeeded (expected refusal)"
fi
grep -qi "already exists" "$workdir/out-refuse.txt" \
    || fail "refusal message missing expected text: $(cat "$workdir/out-refuse.txt")"
after_checksum=$(cksum "$env_file")
[ "$before_checksum" = "$after_checksum" ] \
    || fail "existing .env was modified by a run that should have refused"

# --- (d) --force with piped custom answers substitutes them ---

prev_secret="$secret"
custom_admin="custom-admin@example.test"
custom_smtp_from="custom-from@example.test"
printf '%s\n%s\n' "$custom_admin" "$custom_smtp_from" | "$sut" --force >"$workdir/out-force.txt" 2>&1 \
    || fail "--force run exited non-zero: $(cat "$workdir/out-force.txt")"

admin_email=$(field INITIAL_ADMIN_EMAIL "$env_file")
[ "$admin_email" = "$custom_admin" ] \
    || fail "--force run did not substitute custom admin email: got '$admin_email'"

smtp_from=$(field SMTP_FROM "$env_file")
[ "$smtp_from" = "$custom_smtp_from" ] \
    || fail "--force run did not substitute custom SMTP_FROM: got '$smtp_from'"

new_secret=$(field SESSION_SECRET "$env_file")
is_hex64 "$new_secret" || fail "SESSION_SECRET after --force run is not 64 hex chars: '$new_secret'"
[ "$new_secret" != "$prev_secret" ] || fail "SESSION_SECRET was not regenerated on --force run"

# --- EOF (no input at all) falls back to defaults instead of crashing ---
# Regression guard: under `set -eu`, `read -r` returns non-zero at EOF,
# which previously made the script exit 1 right after the first prompt.

rm -f "$env_file"
"$sut" </dev/null >"$workdir/out-eof.txt" 2>&1 \
    || fail "run with EOF (no input at all) exited non-zero: $(cat "$workdir/out-eof.txt")"
[ -f "$env_file" ] || fail "run with EOF did not create .env"
admin_email=$(field INITIAL_ADMIN_EMAIL "$env_file")
[ "$admin_email" = "$default_admin_email" ] \
    || fail "EOF run did not fall back to default admin email: got '$admin_email'"
smtp_from=$(field SMTP_FROM "$env_file")
[ "$smtp_from" = "$default_smtp_from" ] \
    || fail "EOF run did not fall back to default SMTP_FROM: got '$smtp_from'"

# --- input with no trailing newline on the final answer is accepted ---

rm -f "$env_file"
notrail_admin="notrail-admin@example.test"
notrail_from="notrail-from@example.test"
printf '%s\n%s' "$notrail_admin" "$notrail_from" | "$sut" >"$workdir/out-notrail.txt" 2>&1 \
    || fail "run with no trailing newline on final answer exited non-zero: $(cat "$workdir/out-notrail.txt")"
[ -f "$env_file" ] || fail "run with no trailing newline did not create .env"
admin_email=$(field INITIAL_ADMIN_EMAIL "$env_file")
[ "$admin_email" = "$notrail_admin" ] \
    || fail "no-trailing-newline run did not apply custom admin email: got '$admin_email'"
smtp_from=$(field SMTP_FROM "$env_file")
[ "$smtp_from" = "$notrail_from" ] \
    || fail "no-trailing-newline run did not apply custom SMTP_FROM: got '$smtp_from'"

echo "init-env.test.sh: all assertions passed."
