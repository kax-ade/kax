#!/usr/bin/env bash
#
# Shell-level test for backup.sh's object-store decision (#782). Runs **without Docker**.
#
#   deploy/backup.test.sh
#
# ## What it is defending
#
# backup.sh used to decide "this deployment keeps no objects" from the compose service list
# alone. Since #782 minio is behind a profile, so a stack whose `.env` still configures S3
# while the profile is off has no minio service but a relay set up to archive. backup.sh
# logged "skipping object store (archives are off)" for that stack and wrote a backup with
# every key wrap and no ciphertext. It now refuses when any S3_* is set and minio is absent,
# reading S3_* the way compose does: the shell's environment first, then the env file.
#
# ## How it runs without Docker
#
# The same approach as restore.test.sh: a `docker` stub on `PATH` answers the few calls
# backup.sh makes (`compose config --services`, `compose ps -aq`, `compose exec`, `inspect`,
# `run`). The service list is a knob, because the question here is what backup.sh does with
# a given list, not which list compose would render.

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
  run)     cat >/dev/null 2>&1; echo "tarball"; exit 0 ;;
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
    if has "$svc"; then echo "$svc"; fi ;;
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
  rm -rf "$work/backups"; : > "$work/log"
  printf '%s\n%s\n' "$base_env" "$body" > "$work/.env"
  echo "$name" > "$work/case"
  env -i PATH="$work/bin:$PATH" HOME="$work" \
    STUB_LOG="$work/log" STUB_SERVICES="$services" STUB_CONTAINERS="$containers" \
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
tarred_minio() { find "$work/backups" -name minio-data.tar.gz 2>/dev/null | grep -q .; }

no_minio="postgres redis cadre-api cadre-relay caddy web coturn"
with_minio="$no_minio minio"

# --- 1. The default since #782: no minio, no S3 --------------------------------
run_backup default "$no_minio" "postgres" ""
check "no minio and no S3_* backs up" status_is -eq
check "says the object store was skipped because archives are off" out_has "no S3_\* set - skipping object store"
check "writes a complete backup" completed

# Empty and commented-out values are not "configured".
run_backup empty-values "$no_minio" "postgres" 'S3_ACCESS_KEY_ID=
S3_SECRET_ACCESS_KEY=""
# S3_BUCKET=cadre-archives
S3_BUCKET= # archives off'
check "empty, quoted-empty, commented and comment-only S3_* count as unset" status_is -eq

# --- 2. The silent case this change closes -------------------------------------
run_backup s3-no-minio "$no_minio" "postgres" 'S3_ACCESS_KEY_ID=cadre-access
S3_SECRET_ACCESS_KEY=a-long-enough-secret
S3_BUCKET=cadre-archives'
check "refuses when S3 is configured and there is no minio service" status_is -ne
check "names the variable and the missing profile" out_has "S3_ACCESS_KEY_ID is set, so this deployment is configured to store archives, but this project has no minio service"
check "leaves no completed backup behind" no_backup

# Any one of the three is enough: the relay refuses a partial set rather than ignoring it.
run_backup bucket-only "$no_minio" "postgres" 'S3_BUCKET=cadre-archives'
check "refuses on S3_BUCKET alone" status_is -ne
check "and names S3_BUCKET" out_has "S3_BUCKET is set"

# CRLF line endings, as an .env edited on Windows has.
run_backup crlf "$no_minio" "postgres" "$(printf 'S3_SECRET_ACCESS_KEY=a-long-enough-secret\r')"
check "refuses on a CRLF .env too" status_is -ne
check "naming the variable from the CRLF line" out_has "S3_SECRET_ACCESS_KEY is set"

# compose's dotenv accepts an `export ` prefix and leading whitespace; so must backup.sh, or
# `export S3_BUCKET=...` would read as "archives are off".
run_backup export-prefix "$no_minio" "postgres" 'export S3_BUCKET=cadre-archives'
check "refuses on an export-prefixed S3_BUCKET" status_is -ne
check "naming it" out_has "S3_BUCKET is set"
run_backup leading-space "$no_minio" "postgres" '   S3_ACCESS_KEY_ID=cadre-access'
check "refuses on an indented S3_ACCESS_KEY_ID" status_is -ne
check "naming it too" out_has "S3_ACCESS_KEY_ID is set"

# Compose lets the shell environment override the file, and so does backup.sh.
run_backup shell-env "$no_minio" "postgres" "" S3_BUCKET=cadre-archives
check "refuses when S3_* comes from the shell environment rather than the file" status_is -ne
check "naming the shell's S3_BUCKET" out_has "S3_BUCKET is set"
run_backup shell-overrides-file "$no_minio" "postgres" 'S3_BUCKET=cadre-archives' S3_BUCKET=
check "a shell S3_BUCKET= overrides the file, as it does for compose" status_is -eq

# --- 3. minio present: unchanged ------------------------------------------------
run_backup minio "$with_minio" "postgres minio" 'S3_ACCESS_KEY_ID=cadre-access
S3_SECRET_ACCESS_KEY=a-long-enough-secret
S3_BUCKET=cadre-archives'
check "backs up with minio running and S3 configured" status_is -eq
check "tars the minio volume" tarred_minio

run_backup minio-no-container "$with_minio" "postgres" 'S3_BUCKET=cadre-archives'
check "still refuses a minio service whose volume cannot be resolved" status_is -ne
check "with the existing message" out_has "minio is a service in this project but its /data volume could not be resolved"

echo
echo "backup.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
