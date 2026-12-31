#!/usr/bin/env bash
# One clean revision, one synthetic batch. Existing fixtures own their services.
set -euo pipefail
umask 077
test "$(uname -s)" = Darwin
test -f tests/mac-acceptance.sh
if (( $# )); then echo 'Usage: bash tests/mac-regression.sh' >&2; exit 2; fi
head=$(git rev-parse HEAD)
check_revision() {
  local current changes
  current=$(git rev-parse HEAD)
  changes=$(git status --porcelain --untracked-files=no)
  if [[ "$current" != "$head" || -n "$changes" ]]; then
    echo 'Require a single clean revision throughout the regression' >&2
    exit 1
  fi
}
check_revision
node -e 'require("playwright-core"); if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)'
work=$(mktemp -d /private/tmp/hk-regression.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
trap 'exit 130' INT TERM
export TMPDIR="$work"
HAWKEYE_REGRESSION_ID=$(node -p 'require("node:crypto").randomUUID()')
export HAWKEYE_REGRESSION_ID
printf '%s\n' "$head" "$HAWKEYE_REGRESSION_ID" > "$work/runs.txt"
run_case() {
  echo "Regression: $*"
  "$@" | tee "$work/current.log"
  check_revision
  sed -n 's|^Local run: local/performance/||p' "$work/current.log" >> "$work/runs.txt"
}
# Run in series so the sampling and scale windows have no competing fixtures.
run_case node tests/performance/sampling.mjs
for mode in demo monitor recovery queue clock; do
  run_case bash tests/mac-acceptance.sh "--$mode"
done
run_case bash tests/mac-acceptance.sh --soak 60
run_case bash tests/mac-acceptance.sh --soak-stop
run_case bash tests/mac-acceptance.sh --scale 1000000
node tests/performance/regression.mjs "$work/runs.txt" > "$work/summary.json"
node tests/performance/regression.mjs "$work/runs.txt" --html > "$work/report.html"
check_revision
dest="../local/regression/$HAWKEYE_REGRESSION_ID"
mkdir -p ../local/regression
mkdir "$dest"
cp "$work/runs.txt" "$work/summary.json" "$work/report.html" "$dest/"
echo "Regression PASS $dest/report.html"
