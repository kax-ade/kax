#!/usr/bin/env bash
# Scratch: the TS packages this change can reach, plus Go.
# `pnpm test` bails at plugins/asset-studio, whose two symlink tests need Windows elevation --
# environmental, unrelated, and it stops the client suite from ever running. Deleted after use.
set -uo pipefail
cd "$(dirname "$0")"

for pkg in @cadre/protocol @cadre/crypto @cadre/transport @cadre/adapter @cadre/client; do
  echo "=== $pkg ==="
  pnpm --filter "$pkg" test 2>&1 | grep -E "Test Files|Tests |FAIL|ERR_PNPM|✕" | head -20
done

echo "=== go ==="
(cd services/api && go test ./... 2>&1 | grep -vE "^ok|no test files" | head -20)
echo "go done"
