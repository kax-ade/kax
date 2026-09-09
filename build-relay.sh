#!/usr/bin/env bash
# Scratch helper: build the Go relay so cadre-relay-client's live_relay tests can run.
# Not committed — see .git/info/exclude usage in the session that created it.
set -euo pipefail
cd "$(dirname "$0")/services/api"
out="${TEMP:-/tmp}/cadre-relay.exe"
go build -o "$out" ./cmd/cadre-relay
echo "$out"
