#!/usr/bin/env bash
# Scratch helper: the full Rust workspace suite with the live relay wired up.
set -uo pipefail
cd "$(dirname "$0")/crates"
export CADRE_GO_RELAY_BIN="${TEMP:-/tmp}/cadre-relay.exe"
cargo test --workspace --locked --no-fail-fast 2>&1
