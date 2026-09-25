#!/usr/bin/env bash
#
# Test for the tunnel topology's proxy trust (#879): real caddy, with the global option
# docker-compose.tunnel.yml mounts, in front of an upstream that echoes the X-Forwarded-For it
# receives.
#
#   CADDY_BIN=/path/to/caddy deploy/tunnel-trust.test.sh     # or with caddy on PATH
#
# The request plays the public reverse proxy: it arrives from the trusted address carrying the
# header that proxy writes -- a client-forged entry followed by the client's real address. The
# services trust two hops (TRUST_PROXY=2), so what they attribute a request to is the
# second-from-last entry of the header they receive. That must be the real client, and it must
# differ between two clients. Without the global option caddy replaces the header with the
# proxy's own address, and both clients collapse onto it -- the defect this pins.
#
# Needs a caddy binary. It refuses to pass without one rather than skipping.

set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done; [ -n "${container:-}" ] && docker rm -f "$container" >/dev/null 2>&1; rm -rf "$work"; }
trap cleanup EXIT
pass=0
fail=0
ok() { echo "ok   - $1"; pass=$((pass + 1)); }
bad() { echo "FAIL - $1"; fail=$((fail + 1)); }

upstream_port=18879
caddy_port=18880

# The upstream: answers every request with the X-Forwarded-For it was sent.
cat > "$work/echo.py" <<'PY'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = (self.headers.get("X-Forwarded-For") or "").encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
python3 "$work/echo.py" "$upstream_port" & pids+=($!)

# A Caddyfile shaped like the tunnel's: the real global.d import, a bare-port site, a proxy.
write_caddyfile() { # $1: path of the global option file to import, or /dev/null for none
  mkdir -p "$work/global.d"
  rm -f "$work/global.d/"*
  [ "$1" != /dev/null ] && cp "$1" "$work/global.d/tunnel.caddy"
  cat > "$work/Caddyfile" <<CADDY
{
	admin off
	import $work/global.d/*.caddy
}
:$caddy_port {
	reverse_proxy 127.0.0.1:$upstream_port
}
CADDY
  # The committed file names :80, the tunnel's container port; here caddy listens on a test port.
  [ -f "$work/global.d/tunnel.caddy" ] && sed -i.bak "s/servers :80/servers :$caddy_port/" "$work/global.d/tunnel.caddy"
}

caddy_bin="${CADDY_BIN:-$(command -v caddy || true)}"
start_caddy() {
  if [ -n "$caddy_bin" ]; then
    CADRE_TUNNEL_PROXY_IP=127.0.0.1 "$caddy_bin" run --config "$work/Caddyfile" --adapter caddyfile >"$work/caddy.log" 2>&1 & caddy_pid=$!
    pids+=($caddy_pid)
  else
    echo "error: no caddy binary (set CADDY_BIN) -- refusing to pass without running caddy" >&2; exit 1
  fi
  for _ in $(seq 50); do curl -s -o /dev/null "http://127.0.0.1:$caddy_port/" && return 0; sleep 0.1; done
  echo "caddy did not start:"; cat "$work/caddy.log"; exit 1
}
stop_caddy() { kill "$caddy_pid" 2>/dev/null; wait "$caddy_pid" 2>/dev/null; }

# What a service trusting two hops attributes the request to, as ratelimit.ClientIP walks it: back
# from the right one entry per hop, stopping at the last one there is. So the second-from-last
# entry, or the only one when the header holds one.
attributed() { # $1: the X-Forwarded-For the public proxy sends
  local xff
  if ! xff="$(curl -sf -H "X-Forwarded-For: $1" "http://127.0.0.1:$caddy_port/")" || [ -z "$xff" ]; then
    echo "(request failed)"; return
  fi
  echo "$xff" | awk -F', *' '{ print (NF >= 2 ? $(NF-1) : $NF) }'
}

# --- with the tunnel's global option ------------------------------------------------------
write_caddyfile "$here/caddy/tunnel/global.caddy"
start_caddy
a="$(attributed "198.51.100.66, 203.0.113.7")"
b="$(attributed "203.0.113.8")"
[ "$a" = "203.0.113.7" ] && ok "a client is attributed to its own address, not to a forged entry (got $a)" \
  || bad "a client is attributed to $a, want 203.0.113.7"
[ "$b" = "203.0.113.8" ] && ok "a second client gets its own bucket (got $b)" || bad "a second client is attributed to $b, want 203.0.113.8"
stop_caddy

# --- without it: the defect, so this test is known to be able to fail ---------------------
write_caddyfile /dev/null
start_caddy
a="$(attributed "198.51.100.66, 203.0.113.7")"
b="$(attributed "203.0.113.8")"
[ "$a" = "127.0.0.1" ] && [ "$b" = "127.0.0.1" ] && ok "without the option both clients collapse onto the proxy's address ($a), as #879 reported" \
  || bad "without the option the clients were told apart ($a, $b); this test no longer shows the defect"
stop_caddy

# --- the override actually wires it in -------------------------------------------------------
# The part above tests the file; this tests that docker-compose.tunnel.yml mounts it where the
# Caddyfile imports from, passes the address through, and refuses to start without one.
# Required where a compose CLI is (TUNNEL_TEST_REQUIRE_COMPOSE=1 in the deploy drill).
if docker compose version >/dev/null 2>&1; then
  # An env file that renders the stack: the drill's, or the example. Neither sets the two tunnel
  # variables, which this adds.
  base_env="${TUNNEL_TEST_ENV_FILE:-$here/.env.example}"
  compose() { docker compose --env-file "$work/env" -f "$here/docker-compose.yml" -f "$here/docker-compose.dev.yml" \
    -f "$here/docker-compose.tunnel.yml" --profile proxy config 2>&1; }
  grep -v '^CADRE_TUNNEL_' "$base_env" > "$work/env"
  echo "CADRE_TUNNEL_BIND=192.0.2.10" >> "$work/env"
  if refused="$(compose)"; then
    bad "compose rendered the tunnel stack with no CADRE_TUNNEL_PROXY_IP; it must refuse"
  elif echo "$refused" | grep -q "CADRE_TUNNEL_PROXY_IP"; then
    ok "compose refuses the tunnel stack without CADRE_TUNNEL_PROXY_IP, naming it"
  else
    bad "compose failed for another reason, so the refusal was not shown: $refused"
  fi
  echo "CADRE_TUNNEL_PROXY_IP=192.0.2.20" >> "$work/env"
  if ! rendered="$(compose)"; then
    bad "compose did not render the tunnel stack: $rendered"
  fi
  echo "$rendered" | grep -q "target: /etc/caddy/global.d/tunnel.caddy" \
    && ok "the override mounts the option where the Caddyfile imports from" || bad "the override does not mount caddy/tunnel/global.caddy into /etc/caddy/global.d"
  echo "$rendered" | grep -q "CADRE_TUNNEL_PROXY_IP: 192.0.2.20" \
    && ok "the override passes the proxy address to caddy" || bad "caddy's environment has no CADRE_TUNNEL_PROXY_IP"
elif [ "${TUNNEL_TEST_REQUIRE_COMPOSE:-}" = 1 ]; then
  bad "no docker compose, and TUNNEL_TEST_REQUIRE_COMPOSE=1"
else
  echo "note - no docker compose here, so the override's wiring was not checked (the deploy drill checks it)"
fi

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
