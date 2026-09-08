#!/usr/bin/env bash
# Scratch: the full local surface for the finished slice. Deleted after use.
set -uo pipefail
cd "$(dirname "$0")"

RELAY="${TEMP:-/tmp}/cadre-relay-slice4.exe"
(cd services/api && go build -o "$RELAY" ./cmd/cadre-relay) || { echo "RELAY BUILD FAILED"; exit 1; }

echo "=== rust workspace ==="
(cd crates && CADRE_GO_RELAY_BIN="$RELAY" cargo test --workspace --locked --no-fail-fast 2>&1 \
  | grep -E "^(test result: FAILED|error)|^failures:$|^    [a-z_]+::" | head -30)
echo "rust done"

for pkg in @cadre/protocol @cadre/crypto @cadre/transport @cadre/adapter @cadre/client; do
  echo "=== $pkg ==="
  pnpm --filter "$pkg" test 2>&1 | grep -E "Test Files|Tests |FAIL|ERR_PNPM" | head -20
done

echo "=== go ==="
(cd services/api && go test ./... 2>&1 | grep -vE "^ok|no test files" | head -20)
echo "all done"
