#!/usr/bin/env bash
#
# Shell-level test for coturn/turn-tls-entrypoint.sh (#748). Runs **without Docker**: the
# entrypoint is driven against a fake caddy store with a stub `turnserver` on PATH that records
# its arguments and the signals it receives.
#
#   deploy/turn-tls.test.sh
#
# It pins the two things the entrypoint exists for - coturn is started with the certificate
# caddy issued, and a *renewed* certificate is installed and signalled (SIGUSR2) without a
# restart - plus the edges: it waits for a first certificate and gives up with a reason, picks
# the newest across issuer directories, and forwards a stop signal to coturn.

set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
entry="$here/coturn/turn-tls-entrypoint.sh"
work="$(mktemp -d)"
trap 'if [ -n "${epid:-}" ]; then kill "$epid" 2>/dev/null; fi; rm -rf "$work"' EXIT
pass=0
fail=0
ok() { echo "ok   - $1"; pass=$((pass + 1)); }
bad() { echo "FAIL - $1"; fail=$((fail + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
# Poll for a condition for up to $2 seconds.
eventually() { local i=0; while [ "$i" -lt $(( $2 * 10 )) ]; do eval "$1" && return 0; sleep 0.1; i=$((i + 1)); done; return 1; }

mkdir -p "$work/bin" "$work/store" "$work/tls"
cat > "$work/bin/turnserver" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$work/args"
echo \$\$ > "$work/turnserver.pid"
trap 'cp "$work/tls/cert.pem" "$work/reloaded-with"; echo usr2 >> "$work/signals"' USR2
trap 'echo term >> "$work/signals"; exit 0' TERM
while :; do sleep 0.1; done
STUB
# install(1) with -m/-g stripped: the group `nogroup` does not exist everywhere this runs, and
# the mode is not what is under test.
cat > "$work/bin/install" <<'STUB'
#!/usr/bin/env bash
args=(); skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in -m|-g|-o) skip=1;; -*) ;; *) args+=("$a");; esac
done
exec cp "${args[0]}" "${args[1]}"
STUB
if ! command -v sha256sum >/dev/null; then
  printf '#!/usr/bin/env bash\nexec shasum -a 256 "$@"\n' > "$work/bin/sha256sum"
fi
chmod +x "$work/bin/"*

domain=turn.example.test
# Given in mixed case on purpose: caddy stores the certificate under the lowercased name.
domain_as_configured=Turn.Example.TEST
issue() {  # issue <issuer> <content>
  mkdir -p "$work/store/$1/$domain"
  printf '%s\n' "$2" > "$work/store/$1/$domain/$domain.crt"
  printf 'key for %s\n' "$2" > "$work/store/$1/$domain/$domain.key"
}

# `exec`, so that when this runs in the background its PID *is* the entrypoint's, and a signal
# sent to it is a signal to the entrypoint rather than to a wrapping subshell.
run_entry() {
  exec env PATH="$work/bin:$PATH" CADRE_TURN_DOMAIN="$domain_as_configured" \
    TURN_SECRET=0123456789abcdef0123456789abcdef \
    CADRE_TURN_CERT_STORE="$work/store" CADRE_TURN_TLS_DIR="$work/tls" \
    CADRE_TURN_CONF="$here/coturn/turnserver.conf" \
    CADRE_TURN_CERT_POLL=1 "$@"
}

# --- no certificate ever: gives up with the reason -------------------------------------------
out="$(run_entry env CADRE_TURN_CERT_WAIT=2 bash "$entry" 2>&1)"
status=$?
check "with no certificate it exits non-zero" '[ "$status" -ne 0 ]'
check "and says which name it was waiting for" 'printf "%s" "$out" | grep -q "$domain"'
check "and never started turnserver" '[ ! -e "$work/args" ]'

# --- a certificate that arrives while it waits -----------------------------------------------
( sleep 1.5; issue local "cert-v1" ) &
run_entry env CADRE_TURN_CERT_WAIT=30 bash "$entry" > "$work/log" 2>&1 &
epid=$!
check "it starts turnserver once the certificate appears" 'eventually "[ -s \"$work/args\" ]" 10'
check "with the TLS listener on 5349" 'grep -qx -- "--tls-listening-port=5349" "$work/args"'
check "with the installed copy of caddy's certificate" 'grep -qx -- "--cert=$work/tls/cert.pem" "$work/args" && grep -qx "cert-v1" "$work/tls/cert.pem"'
check "and its key" 'grep -qx -- "--pkey=$work/tls/key.pem" "$work/args" && grep -q "cert-v1" "$work/tls/key.pem"'
check "dropping privileges after binding" 'grep -qx -- "--proc-user=nobody" "$work/args"'
# coturn's defaults are TLS 1.2+ and no DTLS listener; nothing may weaken them, and the removed
# `--no-tlsv1`/`--no-dtls` spellings make coturn print its help and exit, so neither may appear.
check "without lowering the TLS minimum or starting DTLS" '! grep -qE -- "^--(tlsv1|tlsv1_1|dtls)$" "$work/args"'
check "and without option spellings coturn 4.6 no longer knows" '! grep -qE -- "^--no-(tlsv1|tlsv1_1|dtls)$" "$work/args"'
check "with the shared secret in a private config copy" 'grep -qx -- "-c" "$work/args" && grep -qx -- "$work/tls/turnserver.conf" "$work/args" && grep -qx "static-auth-secret=0123456789abcdef0123456789abcdef" "$work/tls/turnserver.conf" && grep -qx "listening-port=3478" "$work/tls/turnserver.conf"'
check "and not on the command line" '! grep -q 0123456789abcdef "$work/args"'

# --- renewal: a newer certificate, from another issuer directory ------------------------------
sleep 1.1   # so the renewed file's mtime is strictly newer
issue acme-v02.api.letsencrypt.org-directory "cert-v2"
check "a renewed certificate is signalled with SIGUSR2" 'eventually "grep -q usr2 \"$work/signals\" 2>/dev/null" 10'
check "and was installed before the signal" 'eventually "grep -qx cert-v2 \"$work/reloaded-with\" 2>/dev/null" 5'
check "without restarting turnserver" '[ "$(grep -c term "$work/signals" 2>/dev/null || true)" = 0 ] && kill -0 "$epid"'
usr2_count="$(grep -c usr2 "$work/signals")"
sleep 2.5
check "an unchanged certificate is not signalled again" '[ "$(grep -c usr2 "$work/signals")" = "$usr2_count" ]'

# --- stop ---------------------------------------------------------------------------------------
# (A crash is tested after the stop, against a fresh run.)
kill -TERM "$epid"
check "a stop signal reaches turnserver" 'eventually "grep -q term \"$work/signals\" 2>/dev/null" 5'
check "and the entrypoint exits" 'eventually "! kill -0 $epid 2>/dev/null" 5'

# --- turnserver dies: the entrypoint must exit too, promptly, so the container restarts ---------
rm -f "$work/args" "$work/signals"
run_entry env CADRE_TURN_CERT_WAIT=30 CADRE_TURN_CERT_POLL=3600 bash "$entry" > "$work/log2" 2>&1 &
epid=$!
eventually '[ -s "$work/turnserver.pid" ] && [ -s "$work/args" ]' 10
kill -KILL "$(cat "$work/turnserver.pid")"
check "a turnserver crash ends the entrypoint within seconds, not at the next hourly poll" 'eventually "! kill -0 $epid 2>/dev/null" 8'
# If it did not exit (the defect this checks for), stop it rather than wait out its sleep.
if kill -0 "$epid" 2>/dev/null; then kill -TERM "$epid"; fi
wait "$epid"; crash_status=$?
check "with a failing status, so the restart policy applies" '[ "$crash_status" -ne 0 ]'
check "and says why" 'grep -q "turnserver exited" "$work/log2"'
epid=""

echo
echo "turn-tls.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
