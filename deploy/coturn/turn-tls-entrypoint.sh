#!/bin/bash
#
# coturn with a TLS listener whose certificate caddy obtains and renews (#748). The entrypoint
# docker-compose.turn-tls.yml gives the coturn service.
#
# The two problems that kept TURN-over-TLS switched off, and how this answers them:
#
# * **Renewal.** coturn reads cert and pkey at startup and again only on SIGUSR2. So this
#   script stays as the parent: it installs the certificate, starts turnserver, and every
#   CADRE_TURN_CERT_POLL seconds (default an hour) compares caddy's current certificate for
#   the TURN name with the one installed. On a change it installs the new pair and sends
#   SIGUSR2. Caddy renews 30 days before expiry, so an hour of lag is irrelevant.
# * **Permissions.** caddy writes its keys 0600, as root. coturn should not run as root, so
#   this starts as root (the compose override sets `user: 0:0`), copies the pair into a tmpfs
#   with the key readable by group nogroup, and turnserver drops to nobody:nogroup after
#   binding (`--proc-user`/`--proc-group`). A reload after that reads the copies as nobody.
#
# caddy's store is mounted read-only at /caddy. Certificates live at
# certificates/<issuer>/<name>/<name>.crt, and the issuer directory differs by CA (Let's
# Encrypt, ZeroSSL, or `local` for the internal CA), so the newest match across issuers wins.

set -euo pipefail

# PID 1 ignores a signal it has no handler for, so without this a `docker stop` during the
# certificate wait below would sit out Docker's whole timeout and end in SIGKILL.
trap 'exit 143' TERM INT

domain="${CADRE_TURN_DOMAIN:?CADRE_TURN_DOMAIN is required}"
# caddy stores certificates under the lowercased name.
domain="$(printf '%s' "$domain" | tr '[:upper:]' '[:lower:]')"
: "${TURN_SECRET:?TURN_SECRET is required}"
store="${CADRE_TURN_CERT_STORE:-/caddy/caddy/certificates}"
out="${CADRE_TURN_TLS_DIR:-/run/coturn-tls}"
poll="${CADRE_TURN_CERT_POLL:-3600}"
wait_limit="${CADRE_TURN_CERT_WAIT:-600}"
step=$(( poll < 10 ? poll : 10 ))
case "$domain" in *[!a-zA-Z0-9.-]*) echo "CADRE_TURN_DOMAIN is not a DNS name" >&2; exit 1;; esac

log() { echo "turn-tls: $*" >&2; }

newest_cert() {
  local newest="" candidate
  for candidate in "$store"/*/"$domain"/"$domain".crt; do
    [ -f "$candidate" ] || continue
    if [ -z "$newest" ] || [ "$candidate" -nt "$newest" ]; then newest="$candidate"; fi
  done
  printf '%s' "$newest"
}

# Every step returns on failure explicitly: `set -e` does not reach inside `$(...)` or an
# `if` condition, which is where this is called, and a failure swallowed here would mark a
# renewal installed while coturn kept - or reloaded - the old pair.
install_pair() {
  local crt="$1" key="${1%.crt}.key" digest
  [ -f "$key" ] || { log "no key beside $crt"; return 1; }
  install -m 0644 "$crt" "$out/cert.pem.new" || return 1
  install -m 0640 -g nogroup "$key" "$out/key.pem.new" || return 1
  mv -f "$out/cert.pem.new" "$out/cert.pem" || return 1
  mv -f "$out/key.pem.new" "$out/key.pem" || return 1
  digest="$(sha256sum "$crt")" || return 1
  printf '%s' "${digest%% *}"
}

mkdir -p "$out"
waited=0
crt="$(newest_cert)"
# On a first boot caddy has not issued the certificate yet; it does so within a minute or two
# once :80 answers. CADRE_TURN_CERT_WAIT (ten minutes), then fail, so compose's restart policy retries and the log
# says why rather than coturn running without the listener this override exists for.
until [ -n "$crt" ]; do
  if [ "$waited" -ge "$wait_limit" ]; then
    log "caddy has not issued a certificate for $domain after ${wait_limit}s; is $domain in DNS and :80 reachable?"
    exit 1
  fi
  log "waiting for caddy to issue a certificate for $domain"
  sleep "$step"
  waited=$((waited + step))
  crt="$(newest_cert)"
done
current="$(install_pair "$crt")" || { log "could not install the certificate for $domain"; exit 1; }
log "installed the certificate for $domain from ${crt#"$store"/}"

# The shared secret goes into a private copy of the config rather than onto turnserver's command
# line, where any user on the host could read it with `ps` - the same reason, and the same
# shape, as the default entrypoint in docker-compose.yml.
conf="$out/turnserver.conf"
( umask 077; cp "${CADRE_TURN_CONF:-/etc/coturn/turnserver.conf}" "$conf"
  printf '\nstatic-auth-secret=%s\n' "$TURN_SECRET" >> "$conf" )

# No protocol-version or DTLS flags, on purpose: coturn 4.6+ accepts nothing below TLS 1.2
# unless `--tlsv1`/`--tlsv1_1` lower the minimum, and starts no DTLS listener unless `--dtls`
# asks for one - and it no longer knows the old `--no-tlsv1`/`--no-dtls` spellings, which make
# it print its help and exit (measured in the drill, run 36066316731).
args=(-c "$conf" --log-file=stdout
  --tls-listening-port=5349 "--cert=$out/cert.pem" "--pkey=$out/key.pem"
  --proc-user=nobody --proc-group=nogroup)
if [ -n "${TURN_EXTERNAL_IP:-}" ]; then args+=("--external-ip=$TURN_EXTERNAL_IP"); fi

turnserver "${args[@]}" &
pid=$!
# This script is PID 1, so it forwards the stop signal itself; `docker stop` would otherwise
# wait out its timeout and SIGKILL coturn mid-allocation.
trap 'kill -TERM "$pid" 2>/dev/null || true; wait "$pid"; exit $?' TERM INT

# Checked every `tick` seconds, not every `poll`: if turnserver dies this script has to exit
# too, promptly, so the container stops and `restart: unless-stopped` brings coturn back -
# which is what the default entrypoint's `exec` gives for free. Plain TURN on 3478 is served
# by the same process, so a crash noticed an hour late would be an hour without any TURN.
# (Polling rather than `wait -n`, which bash only has from 4.3; this also runs under macOS's
# bash 3.2 in deploy/turn-tls.test.sh.)
tick=$(( poll < 5 ? poll : 5 ))
elapsed=0
while kill -0 "$pid" 2>/dev/null; do
  # `sleep & wait` rather than a bare sleep, so a TERM runs the trap immediately.
  sleep "$tick" & wait $! || true
  elapsed=$((elapsed + tick))
  [ "$elapsed" -ge "$poll" ] || continue
  elapsed=0
  crt="$(newest_cert)"
  [ -n "$crt" ] || continue
  # `|| continue`: caddy replaces the file during a renewal, and a read that loses that race
  # must not trip `set -e` and take coturn down with this script.
  next="$(sha256sum "$crt" | cut -d' ' -f1)" || continue
  if [ "$next" != "$current" ]; then
    if current="$(install_pair "$crt")"; then
      kill -USR2 "$pid" && log "reloaded the renewed certificate for $domain"
    fi
  fi
done
set +e
wait "$pid"
status=$?
log "turnserver exited with status $status; stopping so the container restarts"
exit "$(( status == 0 ? 1 : status ))"
