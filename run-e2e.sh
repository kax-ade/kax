#!/usr/bin/env bash
# Scratch: the client e2e suite. Deleted after use.
# CADRE_TEST_BINARY deliberately unset: this branch edits crates/, so a prebuilt binary would be
# stale and its failures would read as broken product code.
set -uo pipefail
cd "$(dirname "$0")"
pnpm --filter @cadre/client test:e2e 2>&1 | tail -60
