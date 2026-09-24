#!/usr/bin/env bash
#
# Shell-level test for restore.sh's writer shutdown (issue #744). Runs **without Docker**.
#
#   deploy/restore.test.sh
#
# ## What it is defending
#
# restore.sh used to stop a service called `relay`. There is no such service - the Go port
# named it `cadre-relay`, next to `cadre-api` - so `compose stop relay` failed with "no
# such service", the failure was swallowed by `>/dev/null 2>&1 || true`, `compose ps -q
# relay` printed nothing, and the guard passed on an empty string. The script then dropped
# and restored the database with the relay (and the api, which it never tried to stop)
# still connected and writing.
#
# Every check below is written against that shape, so a regression to any part of it is
# red rather than silent:
#
#   1. both writers are stopped by name, and the name is one the compose file actually has;
#   2. the "still running" guard is an *assertion* that fails the run, not a print;
#   3. it distinguishes running from merely existing (`--status running`, not a bare
#      `ps -q` - a stopped container still has an id);
#   4. a service that is genuinely absent (caddy behind a profile) is still tolerated,
#      because that is the case the original error swallowing existed for;
#   5. a rename is caught loudly: a writer that `docker compose config --services` does not
#      list aborts before anything is stopped.
#
# ## How it runs without Docker
#
# A `docker` stub goes on `PATH` and answers the handful of invocations restore.sh makes,
# keeping its idea of what is "running" in a file. No daemon, no images, no network, so
# this is the same test on a laptop and on a runner. Its answer to `docker compose config
# --services` is parsed out of `deploy/docker-compose.yml`, so the service list in the
# stub is the real one.

set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/restore.sh"
[ -f "$script" ] || { echo "restore.test.sh: no restore.sh beside this test" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
pass=0
fail=0

sha() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# ---------------------------------------------------------------------------
# The stub.
# ---------------------------------------------------------------------------
mkdir -p "$work/bin" "$work/backup"
cat > "$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
# A docker that answers exactly what restore.sh asks, and records every argument list.
printf '%s\n' "$*" >> "$STUB_LOG"

# Which services this project has. Set by the test, from `docker compose config --services`.
services() { printf '%s\n' "$STUB_SERVICES" | tr ' ' '\n' | grep -v '^$'; }
running()  { cat "$STUB_RUNNING" 2>/dev/null || true; }
set_running() { printf '%s\n' "$@" > "$STUB_RUNNING"; }
is_running() { running | grep -qx "$1"; }

if [ "${1:-}" = "config" ]; then
  # `docker config ...` is not a thing restore.sh does; only `compose config`.
  exit 0
fi

if [ "${1:-}" = "run" ]; then
  # Helper containers: `pg_restore --list` and `tar -tzf -` read their input from stdin.
  # Draining it is enough to return the same status a working helper would.
  cat >/dev/null
  exit "${STUB_RUN_STATUS:-0}"
fi

# `docker compose --env-file X -f Y <subcommand> ...`
shift  # 'compose'
while [ $# -gt 0 ]; do
  case "$1" in
    --env-file|-f|--file) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
sub="${1:-}"
shift || true

case "$sub" in
  config)
    # Only `--services` is used. Anything else gets a plausible empty document.
    case " $* " in
      *" --services "*) services ;;
      *) echo "services: {}" ;;
    esac
    exit 0
    ;;
  stop)
    rc=0
    for svc in "$@"; do
      if ! services | grep -qx "$svc"; then
        echo "no such service: $svc" >&2
        rc=1
        continue
      fi
      # A service listed in STUB_REFUSE_STOP fails *while existing*, which is the case the
      # script must not swallow. One in STUB_UNSTOPPABLE reports success and stays up,
      # which is the case its assertion must catch.
      case " $STUB_REFUSE_STOP " in *" $svc "*) echo "Error response from daemon: cannot stop service $svc" >&2; rc=1; continue;; esac
      case " $STUB_UNSTOPPABLE " in *" $svc "*) continue;; esac
      set_running "$(running | grep -vx "$svc")"
    done
    exit $rc
    ;;
  start)
    cur="$(running)"
    for svc in "$@"; do cur="$cur"$'\n'"$svc"; done
    printf '%s\n' "$cur" | grep -v '^$' > "$STUB_RUNNING"
    exit 0
    ;;
  ps)
    fmt="" ; status="" ; which=()
    while [ $# -gt 0 ]; do
      case "$1" in
        -q|--quiet|-aq|-a) shift ;;
        --status) status="$2"; shift 2 ;;
        --format) fmt="$2"; shift 2 ;;
        -*) shift ;;
        *) which+=("$1"); shift ;;
      esac
    done
    # No `mapfile`: this test is expected to run under bash 3.2 too, which is what a
    # developer's macOS /bin/bash still is.
    if [ ${#which[@]} -eq 0 ]; then
      while IFS= read -r s; do which+=("$s"); done < <(services)
    fi
    for svc in "${which[@]}"; do
      if [ "$status" = "running" ]; then
        is_running "$svc" || continue
      else
        # `ps -q` / `ps -aq`: every container that *exists*, running or not. Real docker
        # prints the id of a stopped container too, and that is the whole reason the guard
        # has to filter on status.
        services | grep -qx "$svc" || continue
      fi
      case "$fmt" in
        *Service*) echo "$svc" ;;
        *) echo "stub$(printf '%s' "$svc" | cksum | cut -d' ' -f1)" ;;
      esac
    done
    exit 0
    ;;
  exec)
    # postgres readiness and the drop/create. Only the text matters to the assertions.
    echo "PostgreSQL 17.0"
    exit "${STUB_EXEC_STATUS:-0}"
    ;;
  up|down|restart|logs)
    # `up -d postgres` / `up -d minio` must leave something for the later `ps -aq`.
    for svc in "$@"; do
      case "$svc" in -*) continue ;; esac
      services | grep -qx "$svc" || continue
      is_running "$svc" || set_running "$(running)"$'\n'"$svc"
    done
    exit 0
    ;;
esac
exit 0
STUB
chmod +x "$work/bin/docker"

# ---------------------------------------------------------------------------
# A backup directory restore.sh will accept: correct checksums, correct manifest.
# ---------------------------------------------------------------------------
: > "$work/backup/postgres.dump"

cat > "$work/.env" <<'ENV'
POSTGRES_PASSWORD=test-password
CADRE_API_SIGNING_KEY=base64-32-bytes-from-openssl-rand
CADRE_RELAY_DOMAIN=relay.example.com
WEB_BASE_URL=https://relay.example.com
ENV

make_backup() {
  local dump_sha env_sha
  dump_sha="$(sha "$work/backup/postgres.dump")"
  env_sha="$(sha "$work/.env")"
  cat > "$work/backup/manifest.json" <<JSON
{
  "createdAt": "2026-08-14T02:47:15Z",
  "postgresVersion": "PostgreSQL 17.0",
  "minioVolume": "",
  "caddyVolume": "",
  "envSha256": "$env_sha",
  "files": {
    "postgres.dump": { "bytes": 0, "sha256": "$dump_sha" }
  }
}
JSON
}
make_backup

# The service list the stub reports is read out of the real compose file, so the names the
# assertions below rely on are the names this deployment actually has - a rename in
# docker-compose.yml turns section 6 red rather than leaving the stub describing a stack
# that no longer exists. Parsed with awk rather than `docker compose config --services`
# so this runs where Docker does not: the top-level `services:` mapping's keys are the
# two-space-indented `name:` lines up to the next top-level key.
services_list="$(awk '
  /^services:[[:space:]]*$/ { in_services = 1; next }
  /^[^[:space:]#]/          { in_services = 0 }
  in_services && /^  [A-Za-z0-9][A-Za-z0-9_.-]*:[[:space:]]*(#.*)?$/ {
    sub(/^  /, ""); sub(/:.*/, ""); print
  }
' "$here/docker-compose.yml" | tr '\n' ' ')"
if [ -z "${services_list// /}" ]; then
  echo "restore.test.sh: could not read any service out of deploy/docker-compose.yml" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Runner.
# ---------------------------------------------------------------------------
run_restore() {
  # run_restore <case-name> <running services> [env assignments...]
  local name="$1" running_services="$2"; shift 2
  : > "$work/log"
  rm -f "$work/running"
  printf '%s\n' $running_services > "$work/running"
  env -i PATH="$work/bin:$PATH" \
    HOME="$work" \
    STUB_LOG="$work/log" \
    STUB_SERVICES="$services_list" \
    STUB_RUNNING="$work/running" \
    STUB_REFUSE_STOP="${STUB_REFUSE_STOP:-}" \
    STUB_UNSTOPPABLE="${STUB_UNSTOPPABLE:-}" \
    CADRE_ENV_FILE="$work/.env" \
    "$@" \
    bash "$script" ${RESTORE_FLAGS---yes} "$work/backup" > "$work/out" 2>&1 < /dev/null
  local status=$?
  printf '%s\n' "$status" > "$work/status"
  return 0
}

check() {  # check <description> <condition...>
  local desc="$1"; shift
  if "$@"; then pass=$((pass + 1)); echo "ok   - $desc"
  else fail=$((fail + 1)); echo "FAIL - $desc"; echo "       status=$(cat "$work/status" 2>/dev/null)"; sed 's/^/       | /' "$work/out"; fi
}

grep_log() { grep -Eq "$1" "$work/log"; }
out_has() { grep -q "$1" "$work/out"; }
log_has() { grep -q "$1" "$work/log"; }

# --- 1. The happy path, and the regression it pins -------------------------
# All three writers are running. caddy is in the service list here, so the "absent caddy"
# tolerance below is exercised separately.
STUB_REFUSE_STOP="" STUB_UNSTOPPABLE=""
run_restore happy "caddy cadre-api cadre-relay postgres redis minio"
check "happy path exits 0" test "$(cat "$work/status")" -eq 0
check "stops cadre-relay, the name the compose file actually has" grep_log "stop cadre-relay"
check "stops cadre-api too, which the old script never stopped" grep_log "stop cadre-api"
check "still stops caddy" grep_log "stop caddy"
check "does not stop a service called 'relay'" bash -c "! grep -Eq 'stop relay(\$| )' '$work/log'"
check "asks docker for the compose service list rather than assuming names" grep_log "config --services"
check "only proceeds to the drop once the writers are down" out_has "recreating the database"
check "logs that it stopped the writers by the derived names" out_has "stopping cadre-relay cadre-api and caddy"

# --- 2. The guard is an assertion ------------------------------------------
# cadre-api answers `stop` successfully and stays up: the exact shape of the original
# defect, where the guard could not tell a running container from a stopped one.
STUB_UNSTOPPABLE="cadre-api"
run_restore unstoppable "caddy cadre-api cadre-relay postgres redis minio"
check "refuses when a writer survives 'compose stop' (non-zero exit)" test "$(cat "$work/status")" -ne 0
check "says which writers are still running" out_has "postgres writers are still running"
check "never reaches the database drop" bash -c "! grep -q 'recreating the database' '$work/out'"
STUB_UNSTOPPABLE=""

# --- 3. A stop that fails while the service exists is not swallowed --------
STUB_REFUSE_STOP="cadre-relay"
run_restore refuse "caddy cadre-api cadre-relay postgres redis minio"
check "refuses when 'compose stop cadre-relay' itself fails" test "$(cat "$work/status")" -ne 0
check "reports the stop failure instead of swallowing it" out_has "compose stop cadre-relay failed"
check "never reaches the database drop" bash -c "! grep -q 'recreating the database' '$work/out'"
STUB_REFUSE_STOP=""

# --- 4. A truly absent optional service is still tolerated -----------------
# caddy behind a profile: `compose stop caddy` fails with "no such service", which is the
# benign case the original `|| true` was there for. It must not abort the restore.
no_caddy="$(printf '%s\n' $services_list | grep -vx caddy | tr '\n' ' ')"
saved="$services_list"; services_list="$no_caddy"
run_restore no-caddy "cadre-api cadre-relay postgres redis minio"
check "restores with no caddy service in the project" test "$(cat "$work/status")" -eq 0
check "says caddy was skipped rather than silently ignoring the failure" out_has "not services in this project, skipped: caddy"
services_list="$saved"

# --- 5. A rename fails loudly, before anything is stopped ------------------
renamed="$(printf '%s\n' $services_list | sed 's/^cadre-relay$/cadre-relayd/' | tr '\n' ' ')"
services_list="$renamed"
run_restore rename "caddy cadre-api cadre-relayd postgres redis minio"
check "refuses when a writer is not a service in this project" test "$(cat "$work/status")" -ne 0
check "names the missing service and points at the list to update" out_has "'cadre-relay' is not a service in this compose project"
check "stops nothing at all when the name is wrong" bash -c "! grep -Eq 'stop ' '$work/log'"
check "never reaches the database drop" bash -c "! grep -q 'recreating the database' '$work/out'"
# Without --yes: the rename is refused before the operator is asked to confirm, so nobody
# types 'restore' into a script that was never going to be able to do it safely.
RESTORE_FLAGS="" run_restore rename-prompt "caddy cadre-api cadre-relayd postgres redis minio"
check "refuses a renamed writer before the confirmation prompt" bash -c "! grep -q \"Type 'restore'\" '$work/out' && grep -q \"'cadre-relay' is not a service\" '$work/out'"
services_list="$saved"

# --- 6. The real compose file still has the writers ------------------------
# The list above is derived from deploy/docker-compose.yml, so this is the assertion that
# `cadre-relay` and `cadre-api` are still what this deployment calls them.
check "docker-compose.yml still declares cadre-relay" bash -c "printf '%s\n' $services_list | grep -qx cadre-relay"
check "docker-compose.yml still declares cadre-api" bash -c "printf '%s\n' $services_list | grep -qx cadre-api"
check "docker-compose.yml no longer declares a bare 'relay'" bash -c "! printf '%s\n' $services_list | grep -qx relay"

echo
echo "restore.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
