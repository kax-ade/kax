#!/usr/bin/env bash
# Scratch: the TS surface slice 5 can reach, plus the e2e suite. Deleted after use.
set -uo pipefail
cd "$(dirname "$0")"

for pkg in @cadre/protocol @cadre/crypto @cadre/transport @cadre/adapter @cadre/client; do
  echo "=== $pkg ==="
  pnpm --filter "$pkg" test 2>&1 | grep -E "Test Files|Tests |FAIL|ERR_PNPM" | head -20
done

echo "=== client e2e ==="
pnpm --filter @cadre/client test:e2e 2>&1 | grep -E "^  [0-9]+ (passed|failed|skipped)|^    \[chromium\]" | head -30
echo "all done"
