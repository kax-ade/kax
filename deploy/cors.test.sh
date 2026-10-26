#!/usr/bin/env bash
#
# Test for the relay's CORS: the committed deploy/caddy/Caddyfile, run by real caddy, with its
# upstreams pointed at a local stub that answers every path 200.
#
#   CADDY_BIN=/path/to/caddy deploy/cors.test.sh     # or with caddy on PATH
#
# What it pins:
#   - every app origin (the desktop webviews and the phone's capacitor://localhost and
#     https://localhost) gets its preflight answered and its real response marked readable;
#   - every response carries Access-Control-Allow-Origin exactly once -- two copies, which a
#     proxy in front of caddy that adds its own produces, are refused by the browser even when
#     they match, and only on real requests, so it reads as a relay bug;
#   - an unlisted origin gets no Access-Control-Allow-Origin at all;
#   - the nginx vhost that proxies to this Caddyfile adds no CORS header of its own.
#
# Needs a caddy binary. It refuses to pass without one rather than skipping.

set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done; rm -rf "$work"; }
trap cleanup EXIT
pass=0
fail=0
ok() { echo "ok   - $1"; pass=$((pass + 1)); }
bad() { echo "FAIL - $1"; fail=$((fail + 1)); }

upstream_port=18881
caddy_port=18882

# The upstream: 200 for every method and path, with no CORS header of its own, as Go sends none.
cat > "$work/stub.py" <<'PY'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def answer(self):
        self.send_response(200); self.send_header("Content-Length", "2"); self.end_headers()
        self.wfile.write(b"{}")
    do_GET = do_POST = do_OPTIONS = answer
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
python3 "$work/stub.py" "$upstream_port" & pids+=($!)

# The committed Caddyfile, with every `reverse_proxy` upstream pointed at the stub, the two
# import globs at an empty directory, and the admin endpoint off so a caddy already running on
# the machine cannot collide with this one on :2019. Nothing else is changed.
mkdir -p "$work/empty"
sed -E -e "s#^([[:space:]]*reverse_proxy)[[:space:]]+[^[:space:]]+#\\1 127.0.0.1:$upstream_port#" \
    -e "s#/etc/caddy/global.d/\\*.caddy#$work/empty/*.caddy#" \
    -e "s#/etc/caddy/sites.d/\\*.caddy#$work/empty/*.caddy#" \
    "$here/caddy/Caddyfile" > "$work/Caddyfile.body"
# `admin off` goes in a global block of its own, prepended rather than spliced into the file's,
# because a sed newline in a replacement is a GNU extension the macOS sed does not have.
# Caddy merges repeated global option blocks.
{ printf '{\n\tadmin off\n}\n\n'; cat "$work/Caddyfile.body"; } > "$work/Caddyfile"
# A rewrite that missed an upstream would send that route to a name this machine cannot resolve
# and the assertions below would be about a 502, so refuse to run on one.
if grep -E '^[[:space:]]*reverse_proxy' "$work/Caddyfile" | grep -vq "127.0.0.1:$upstream_port\$"; then
  echo "error: an upstream was not rewritten to the stub:" >&2
  grep -E '^[[:space:]]*reverse_proxy' "$work/Caddyfile" | grep -v "127.0.0.1:$upstream_port\$" >&2; exit 1
fi

caddy_bin="${CADDY_BIN:-$(command -v caddy || true)}"
if [ -z "$caddy_bin" ]; then
  echo "error: no caddy binary (set CADDY_BIN) -- refusing to pass without running caddy" >&2; exit 1
fi
CADRE_RELAY_DOMAIN=":$caddy_port" CADDY_TLS_DIRECTIVE="" XDG_DATA_HOME="$work" XDG_CONFIG_HOME="$work" \
  "$caddy_bin" run --config "$work/Caddyfile" --adapter caddyfile >"$work/caddy.log" 2>&1 & pids+=($!)
# Ready means the stub answers *through* caddy, not merely that caddy is listening.
ready() { [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$caddy_port/auth/challenge")" = 200 ]; }
for _ in $(seq 50); do ready && break; sleep 0.1; done
ready || { echo "caddy did not come up in front of the stub:"; cat "$work/caddy.log"; exit 1; }

# The response headers, CRs stripped; a transport failure prints nothing, which `status` then
# reports as empty and every assertion below treats as a failure. $1: method, $2: origin, $3: path.
headers() {
  if [ "$1" = OPTIONS ]; then
    curl -s -m 5 -o /dev/null -D - -X OPTIONS -H "Origin: $2" -H "Access-Control-Request-Method: POST" \
      -H "Access-Control-Request-Headers: authorization, content-type" "http://127.0.0.1:$caddy_port$3" | tr -d '\r'
  else
    curl -s -m 5 -o /dev/null -D - -X "$1" -H "Origin: $2" "http://127.0.0.1:$caddy_port$3" | tr -d '\r'
  fi
}
status() { echo "$1" | head -1 | awk '{print $2}'; }
allow_origins() { echo "$1" | grep -i '^access-control-allow-origin:' | sed 's/^[^:]*: *//'; }

# One path per upstream: the api, the relay, and the plugin registry.
paths=(/auth/challenge /machines /registry/v1/packages)

for origin in http://localhost:3000 http://tauri.localhost https://tauri.localhost tauri://localhost \
              capacitor://localhost https://localhost; do
  h="$(headers OPTIONS "$origin" /auth/challenge)"
  if [ "$(status "$h")" = 204 ] && [ "$(allow_origins "$h")" = "$origin" ] \
     && echo "$h" | grep -qi '^access-control-allow-headers:.*authorization'; then
    ok "preflight from $origin is answered 204 and allows it"
  else
    bad "preflight from $origin: status $(status "$h"), allow-origin '$(allow_origins "$h")'"
  fi
  for path in "${paths[@]}"; do
    for method in GET POST; do
      h="$(headers "$method" "$origin" "$path")"
      got="$(allow_origins "$h")"
      if [ "$(status "$h")" = 200 ] && [ "$got" = "$origin" ]; then
        ok "$method $path from $origin reaches the service and carries Access-Control-Allow-Origin once"
      else
        bad "$method $path from $origin: status '$(status "$h")', Access-Control-Allow-Origin '$(echo "$got" | paste -sd'|' -)' (want 200 and exactly '$origin')"
      fi
    done
  done
done

for origin in https://evil.example http://localhost:3001 capacitor://evil https://localhost.evil.example; do
  for method in OPTIONS GET; do
    h="$(headers "$method" "$origin" /auth/challenge)"
    # A response is required: no headers at all would be a dead caddy, not a refusal.
    if [ -n "$(status "$h")" ] && [ -z "$(allow_origins "$h")" ]; then
      ok "$method from unlisted $origin is answered without Access-Control-Allow-Origin"
    else
      bad "$method from unlisted $origin: status '$(status "$h")', allowed '$(allow_origins "$h")'"
    fi
  done
done

# The vhost proxies to this Caddyfile, so any CORS header it adds is a second copy.
# Matched on the directive, not on the text, so a comment that names the header is not a hit.
vhost="$here/nginx/relay.example.com.conf"
if [ ! -r "$vhost" ]; then
  bad "$vhost is missing or unreadable, so it was not checked"
elif grep -Eiq '^[[:space:]]*(add_header|more_set_headers)[[:space:]].*access-control-' "$vhost"; then
  bad "$vhost adds an Access-Control-* header; caddy already answers CORS behind it"
else
  ok "the nginx vhost in front of caddy adds no CORS header of its own"
fi

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
