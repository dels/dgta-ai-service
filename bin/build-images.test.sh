#!/bin/sh
# build-images.test.sh - automated tests for bin/build-images.
#
# Tests the parts of bin/build-images that are cheaply testable without a
# real Docker build, using a PATH-shadowed `docker` mock - no shell-testing
# framework/dependency is used. The real build-and-smoke-test path (a real
# `docker build` + running both images together) is exercised by running
# the real bin/build-images directly (see its own top-of-file comment),
# not duplicated here.
#
# USAGE
#     bin/build-images.test.sh
#     bin/build-images.test.sh --help
#
# WHAT IT CHECKS
#     - --help / -h exit 0 with non-empty output
#     - an unknown option is rejected, before docker is ever touched - a
#       PATH-shadowed mock `docker` proves this: if the real script ever
#       called docker, the mock would leave a marker file, which this test
#       checks for
#     - `--tag` with no following value is rejected the same way
#     - a missing .env is rejected with a clear message, before docker is
#       ever touched
#
# EXIT STATUS
#     0   all assertions passed
#     1   a test setup problem or assertion failure (message says which)
#
# This is run as part of `pnpm test:scripts` (see package.json: that run
# covers only this script's own argument handling, via mocks - not a real
# Docker build), or directly as shown above.

set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH='' cd -- "$script_dir/.." && pwd)
real_build_images="$repo_root/bin/build-images"

print_help() {
    cat <<'EOF'
build-images.test.sh - automated tests for bin/build-images

USAGE
    bin/build-images.test.sh
    bin/build-images.test.sh --help

WHAT IT CHECKS
    --help/-h, unknown-option rejection, --tag-with-no-value rejection,
    and missing-.env rejection - all asserted to never touch docker. See
    the top-of-file comment for the full list.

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
            echo "build-images.test.sh: unknown option: $arg" >&2
            echo "Run 'bin/build-images.test.sh --help' for usage." >&2
            exit 1
            ;;
    esac
done

if [ ! -x "$real_build_images" ]; then
    echo "build-images.test.sh: cannot find executable $real_build_images" >&2
    exit 1
fi

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

workdir=$(mktemp -d "${TMPDIR:-/tmp}/dgta-build-images-test.XXXXXX")
cleanup() { rm -rf "$workdir"; }
trap cleanup EXIT INT TERM

mkdir -p "$workdir/bin"
marker="$workdir/docker-was-called"

# A mock `docker` that proves (via a marker file) whether it was ever
# invoked - used to assert the early-exit paths below never reach a real
# docker call.
cat > "$workdir/bin/docker" <<EOF
#!/bin/sh
touch "$marker"
exit 0
EOF
chmod +x "$workdir/bin/docker"

run_sut() {
    PATH="$workdir/bin:$PATH" "$real_build_images" "$@"
}

echo "Test: --help exits 0 with non-empty output"
help_output=$(run_sut --help) || fail "--help exited non-zero"
[ -n "$help_output" ] || fail "--help produced no output"

echo "Test: -h exits 0 with non-empty output"
help_output=$(run_sut -h) || fail "-h exited non-zero"
[ -n "$help_output" ] || fail "-h produced no output"

echo "Test: unknown option is rejected without ever touching docker"
rm -f "$marker"
if run_sut --bogus-option >/dev/null 2>&1; then
    fail "an unknown option should have been rejected"
fi
[ ! -f "$marker" ] || fail "an unknown option reached docker before being rejected"

echo "Test: --tag with no following value is rejected without ever touching docker"
rm -f "$marker"
if run_sut --tag >/dev/null 2>&1; then
    fail "--tag with no value should have been rejected"
fi
[ ! -f "$marker" ] || fail "--tag with no value reached docker before being rejected"

echo "Test: a missing .env is rejected without ever touching docker"
rm -f "$marker"
missing_env_dir=$(mktemp -d "${TMPDIR:-/tmp}/dgta-build-images-test-noenv.XXXXXX")
mkdir -p "$missing_env_dir/bin"
cp "$real_build_images" "$missing_env_dir/bin/build-images"
chmod +x "$missing_env_dir/bin/build-images"
if PATH="$workdir/bin:$PATH" "$missing_env_dir/bin/build-images" >/dev/null 2>&1; then
    rm -rf "$missing_env_dir"
    fail "a missing .env should have been rejected"
fi
[ ! -f "$marker" ] || { rm -rf "$missing_env_dir"; fail "a missing .env reached docker before being rejected"; }
rm -rf "$missing_env_dir"

echo "All build-images.test.sh assertions passed."
