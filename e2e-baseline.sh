#!/usr/bin/env bash
# Scratch: are the 9 plugin/csp e2e failures already there at origin/main?
#
# Detaches this worktree onto origin/main, runs only those specs, and comes back. Safe because
# everything is committed; node_modules and dist are untracked so they survive the checkout, which
# is why this is done here rather than in a fresh worktree that would need a full install.
# Deleted after use.
set -uo pipefail
cd "$(dirname "$0")"

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
echo "returning to $BRANCH afterwards"

git checkout --detach origin/main || { echo "CHECKOUT FAILED"; exit 1; }
echo "now at $(git rev-parse --short HEAD)"

cd packages/client
pnpm exec playwright test --config playwright.config.ts \
  e2e/csp.spec.ts e2e/plugin-2d-catalogue.spec.ts e2e/plugin-2d-studio.spec.ts \
  e2e/plugin-editor-remote.spec.ts e2e/plugin-real-daemon.spec.ts e2e/plugin-restore.spec.ts \
  2>&1 | tail -25
cd ../..

git checkout "$BRANCH"
echo "back on $(git rev-parse --abbrev-ref HEAD)"
