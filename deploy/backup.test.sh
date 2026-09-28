#!/usr/bin/env bash
#
# Shell-level test for backup.sh's object-store handling (#782, #997). Runs **without Docker**.
#
#   deploy/backup.test.sh
#
# ## What it is defending
#
# 1. backup.sh used to decide "this deployment keeps no objects" from the compose service list
#    alone. The object store is behind a profile, so a stack whose `.env` still configures S3
#    while the profile is off has no store service but a relay set up to archive, and backup.sh
#    wrote a backup with every key wrap and no ciphertext. It now refuses when any S3_* is set
#    and garage is absent, reading S3_* the way compose does: the shell first, then the file.
# 2. Garage is stopped for a consistent copy of its two volumes and must be started again -
#    also when a tar fails, and not when an operator had it stopped already.
#
# ## How it runs without Docker
#
# The same approach as restore.test.sh: a `docker` stub on `PATH` answers the few calls
# backup.sh makes (`compose config --services`, `compose ps`, `compose stop|start`,
# `compose exec`, `inspect`, `run`). The service list, the created containers and the running
# ones are knobs, because the question here is what backup.sh does with them, not which list
# compose would render.

set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/backup.sh"
[ -f "$script" ] || { echo "backup.test.sh: no backup.sh beside this test" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
pass=0
fail=0

mkdir -p "$work/bin"
cat > "$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
has() { case " $STUB_CONTAINERS " in *" $1 "*) return 0;; esac; return 1; }
case "${1:-}" in
  run)     cat >/dev/null 2>&1; [ -n "${STUB_FAIL_TAR:-}" ] && exit 1; echo "tarball"; exit 0 ;;
  inspect) echo "vol-${*: -1}"; exit 0 ;;
  compose) ;;
  *)       echo "stub: unexpected docker $*" >&2; exit 2 ;;
esac
shift
while [ $# -gt 0 ]; do
  case "$1" in --env-file|-f|-p) shift 2 ;; *) break ;; esac
done
cmd="${1:-}"; shift || true
case "$cmd" in
  config) printf '%s\n' $STUB_SERVICES ;;
  ps)
    svc="${*: -1}"
    case "$*" in
      *--status*)
        # A service in the running file is `running`; one in STUB_RESTARTING is `restarting`
        # (between crash-loop attempts) and is reported only when that status is asked for -
        # which is what makes the backup's `--status restarting` observable here.
        if grep -qx "$svc" "$STUB_RUNNING_FILE" 2>/dev/null; then echo "$svc"
        elif case " ${STUB_RESTARTING:-} " in *" $svc "*) true;; *) false;; esac \
             && [ ! -e "$STUB_RUNNING_FILE.stopped-$svc" ] \
             && case "$*" in *"--status restarting"*) true;; *) false;; esac; then echo "$svc"; fi ;;
      *) if has "$svc"; then echo "$svc"; fi ;;
    esac ;;
  stop)
    svc="${*: -1}"
    [ -n "${STUB_STOP_NOOP:-}" ] || { grep -vx "$svc" "$STUB_RUNNING_FILE" > "$STUB_RUNNING_FILE.n" || true; mv "$STUB_RUNNING_FILE.n" "$STUB_RUNNING_FILE"; : > "$STUB_RUNNING_FILE.stopped-$svc"; } ;;
  start)
    svc="${*: -1}"
    [ -z "${STUB_START_FAILS:-}" ] || exit 1
    echo "$svc" >> "$STUB_RUNNING_FILE" ;;
  exec)
    case "$*" in
      *pg_dump*)  echo "dump" ;;
      *--version*) echo "PostgreSQL 17.0" ;;
    esac ;;
  *) echo "stub: unexpected compose $cmd" >&2; exit 2 ;;
esac
STUB
chmod +x "$work/bin/docker"

base_env='POSTGRES_PASSWORD=test-password
REDIS_PASSWORD=test-redis-password'

# run_backup <case> <services> <containers> <env file body> [env assignments...]
run_backup() {
  local name="$1" services="$2" containers="$3" body="$4"; shift 4
  local STUB_RUNNING_INIT="" arg
  for arg in "$@"; do case "$arg" in STUB_RUNNING_INIT=*) STUB_RUNNING_INIT="${arg#STUB_RUNNING_INIT=}";; esac; done
  rm -rf "$work/backups"; : > "$work/log"
  printf '%s\n%s\n' "$base_env" "$body" > "$work/.env"
  echo "$name" > "$work/case"
  rm -f "$work"/running.stopped-*
  printf '%s\n' ${STUB_RUNNING_INIT:-} > "$work/running"
  env -i PATH="$work/bin:$PATH" HOME="$work" \
    STUB_LOG="$work/log" STUB_SERVICES="$services" STUB_CONTAINERS="$containers" \
    STUB_RUNNING_FILE="$work/running" \
    CADRE_ENV_FILE="$work/.env" CADRE_BACKUP_DIR="$work/backups" \
    "$@" \
    bash "$script" > "$work/out" 2>&1 < /dev/null
  echo $? > "$work/status"
}

check() {  # check <description> <condition...>
  local desc="$1"; shift
  if "$@"; then pass=$((pass + 1)); echo "ok   - $desc"
  else fail=$((fail + 1)); echo "FAIL - $desc"; echo "       case=$(cat "$work/case") status=$(cat "$work/status")"; sed 's/^/       | /' "$work/out"; fi
}
status_is() {  # status_is -eq|-ne : the exit status compared against 0
  local got; got="$(cat "$work/status")"
  case "$1" in -eq) [ "$got" -eq 0 ];; -ne) [ "$got" -ne 0 ];; *) return 2;; esac
}
out_has() { grep -q "$1" "$work/out"; }
completed() { [ -n "$(find "$work/backups" -mindepth 2 -maxdepth 2 -name manifest.json 2>/dev/null)" ]; }
no_backup() { ! completed; }
tarred_garage() {
  find "$work/backups" -name garage-meta.tar.gz 2>/dev/null | grep -q . \
    && find "$work/backups" -name garage-data.tar.gz 2>/dev/null | grep -q .
}
log_has() { grep -q "$1" "$work/log"; }
log_lacks() { ! grep -q "$1" "$work/log"; }
# stop, then both tars, then start - in that order in the stub's call log.
stopped_tarred_started() {
  awk '/compose .* stop garage/{s=NR} /^docker run /{r=NR} /compose .* start garage/{t=NR} END{exit !(s && r && t && s<r && r<t)}' "$work/log"
}
manifest_says_garage() { grep -q '"objectStore": "garage"' "$work"/backups/*/manifest.json; }

no_garage="postgres redis cadre-api cadre-relay caddy web coturn"
with_garage="$no_garage garage garage-init"

# --- 1. The default: no garage, no S3 ------------------------------------------
run_backup default "$no_garage" "postgres" ""
check "no garage and no S3_* backs up" status_is -eq
check "says the object store was skipped because archives are off" out_has "no S3_\* set - skipping object store"
check "writes a complete backup" completed

# Empty and commented-out values are not "configured".
run_backup empty-values "$no_garage" "postgres" 'S3_ACCESS_KEY_ID=
S3_SECRET_ACCESS_KEY=""
# S3_BUCKET=cadre-archives
S3_BUCKET= # archives off'
check "empty, quoted-empty, commented and comment-only S3_* count as unset" status_is -eq

# --- 2. The silent case this change closes -------------------------------------
run_backup s3-no-garage "$no_garage" "postgres" 'S3_ACCESS_KEY_ID=cadre-access
S3_SECRET_ACCESS_KEY=a-long-enough-secret
S3_BUCKET=cadre-archives'
check "refuses when S3 is configured and there is no garage service" status_is -ne
check "names the variable and the missing profile" out_has "S3_ACCESS_KEY_ID is set, so this deployment is configured to store archives, but this project has no garage service"
check "leaves no completed backup behind" no_backup

# Any one of the three is enough: the relay refuses a partial set rather than ignoring it.
run_backup bucket-only "$no_garage" "postgres" 'S3_BUCKET=cadre-archives'
check "refuses on S3_BUCKET alone" status_is -ne
check "and names S3_BUCKET" out_has "S3_BUCKET is set"

# CRLF line endings, as an .env edited on Windows has.
run_backup crlf "$no_garage" "postgres" "$(printf 'S3_SECRET_ACCESS_KEY=a-long-enough-secret\r')"
check "refuses on a CRLF .env too" status_is -ne
check "naming the variable from the CRLF line" out_has "S3_SECRET_ACCESS_KEY is set"

# compose's dotenv accepts an `export ` prefix and leading whitespace; so must backup.sh, or
# `export S3_BUCKET=...` would read as "archives are off".
run_backup export-prefix "$no_garage" "postgres" 'export S3_BUCKET=cadre-archives'
check "refuses on an export-prefixed S3_BUCKET" status_is -ne
check "naming it" out_has "S3_BUCKET is set"
run_backup leading-space "$no_garage" "postgres" '   S3_ACCESS_KEY_ID=cadre-access'
check "refuses on an indented S3_ACCESS_KEY_ID" status_is -ne
check "naming it too" out_has "S3_ACCESS_KEY_ID is set"

# Compose lets the shell environment override the file, and so does backup.sh.
run_backup shell-env "$no_garage" "postgres" "" S3_BUCKET=cadre-archives
check "refuses when S3_* comes from the shell environment rather than the file" status_is -ne
check "naming the shell's S3_BUCKET" out_has "S3_BUCKET is set"
run_backup shell-overrides-file "$no_garage" "postgres" 'S3_BUCKET=cadre-archives' S3_BUCKET=
check "a shell S3_BUCKET= overrides the file, as it does for compose" status_is -eq

# --- 3. garage present -------------------------------------------------------------
s3_env='S3_ACCESS_KEY_ID=cadre-access
S3_SECRET_ACCESS_KEY=a-long-enough-secret
S3_BUCKET=cadre-archives'
run_backup garage "$with_garage" "postgres garage" "$s3_env" STUB_RUNNING_INIT="postgres garage"
check "backs up with garage running and S3 configured" status_is -eq
check "tars both garage volumes" tarred_garage
check "stops garage, tars, then starts it again, in that order" stopped_tarred_started
check "records objectStore=garage in the manifest" manifest_says_garage

run_backup garage-stopped "$with_garage" "postgres garage" "$s3_env" STUB_RUNNING_INIT="postgres"
check "backs up a garage an operator had stopped" status_is -eq
check "still tars both volumes" tarred_garage
check "and leaves it stopped: no stop" log_lacks "stop garage"
check "and no start" log_lacks "start garage"

run_backup garage-tar-fails "$with_garage" "postgres garage" "$s3_env" STUB_RUNNING_INIT="postgres garage" STUB_FAIL_TAR=1
check "a failed garage tar fails the backup" status_is -ne
check "naming the volume that failed" out_has "garage metadata volume tar failed"
check "but starts garage again anyway" log_has "start garage"
check "and leaves no completed backup" no_backup

# A Garage between crash-loop attempts is `restarting`, not stopped: it is stopped like a running one.
run_backup garage-restarting "$with_garage" "postgres garage" "$s3_env" STUB_RUNNING_INIT="postgres" STUB_RESTARTING=garage
check "a restarting garage is stopped before the tar, like a running one" stopped_tarred_started

# stop "succeeds" but the container is still up: refuse rather than tar under a live writer.
run_backup garage-wont-stop "$with_garage" "postgres garage" "$s3_env" STUB_RUNNING_INIT="postgres garage" STUB_STOP_NOOP=1
check "refuses when garage is still up after stop" status_is -ne
check "saying so" out_has "garage is still up after 'compose stop garage'"
check "and tars nothing" bash -c "! grep -q '^docker run' '$work/log'"

# The tars succeed but garage cannot be started again: the backup is kept, the run fails.
run_backup garage-start-fails "$with_garage" "postgres garage" "$s3_env" STUB_RUNNING_INIT="postgres garage" STUB_START_FAILS=1
check "a garage that cannot be started again fails the run" status_is -ne
check "naming the outage and the fix" out_has "garage could not be started again: run docker compose start garage"
check "but keeps the backup it took" completed

run_backup garage-no-container "$with_garage" "postgres" 'S3_BUCKET=cadre-archives'
check "refuses a garage service whose volumes cannot be resolved" status_is -ne
check "with its message" out_has "garage is a service in this project but its volumes could not be resolved"

echo
echo "backup.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
