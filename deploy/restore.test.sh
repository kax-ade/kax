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
#   2. the "still running" guard is an *assertion* that fails the run, not a print, and it
#      runs before the drop rather than after;
#   3. it filters by container state explicitly, and counts `restarting` as up - a
#      crash-looping writer is not `running` between attempts, and still reconnects;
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

# Which services this project has. Set by the test, from the real docker-compose.yml.
services() { printf '%s\n' "$STUB_SERVICES" | tr ' ' '\n' | grep -v '^$'; }
# Container state, one `<service> <state>` line per container that exists. A service with no
# line has no container. States are compose's own: running, restarting, exited.
state_of() { awk -v s="$1" '$1 == s { print $2 }' "$STUB_STATE" 2>/dev/null; }
set_state() {
  { awk -v s="$1" '$1 != s' "$STUB_STATE" 2>/dev/null; echo "$1 $2"; } > "$STUB_STATE.new"
  mv "$STUB_STATE.new" "$STUB_STATE"
}

if [ "${1:-}" = "config" ]; then
  # `docker config ...` is not a thing restore.sh does; only `compose config`.
  exit 0
fi

if [ "${1:-}" = "inspect" ]; then
  # The volume mounted at the path the format string asks for, named after it.
  case "$*" in
    */var/lib/garage/meta*) echo "stub-garage-meta" ;;
    */var/lib/garage/data*) echo "stub-garage-data" ;;
    *) echo "stub-volume" ;;
  esac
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
    [ "${STUB_CONFIG_STATUS:-0}" -eq 0 ] || { echo "stub: config failed" >&2; exit "$STUB_CONFIG_STATUS"; }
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
      # script must not swallow. One in STUB_UNSTOPPABLE reports success and is left in
      # STUB_UNSTOPPABLE_STATE (default `running`), which is the case its assertion must
      # catch - `restarting` being the crash-loop variant of it.
      case " $STUB_REFUSE_STOP " in *" $svc "*) echo "Error response from daemon: cannot stop service $svc" >&2; rc=1; continue;; esac
      case " $STUB_UNSTOPPABLE " in *" $svc "*) set_state "$svc" "${STUB_UNSTOPPABLE_STATE:-running}"; continue;; esac
      [ -z "$(state_of "$svc")" ] || set_state "$svc" exited
    done
    exit $rc
    ;;
  start)
    for svc in "$@"; do set_state "$svc" running; done
    exit 0
    ;;
  ps)
    [ "${STUB_PS_STATUS:-0}" -eq 0 ] || { echo "stub: ps failed" >&2; exit "$STUB_PS_STATUS"; }
    # compose v2 semantics, from docker/compose cmd/compose/ps.go: without `-a` only running
    # containers are listed; `--status` is a repeatable filter on the container's state and
    # implies `--all`.
    fmt="" ; all=0 ; statuses=" " ; which=()
    while [ $# -gt 0 ]; do
      case "$1" in
        -aq|-qa|-a|--all) all=1; shift ;;
        -q|--quiet) shift ;;
        --status) statuses="$statuses$2 "; all=1; shift 2 ;;
        --status=*) statuses="$statuses${1#--status=} "; all=1; shift ;;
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
      st="$(state_of "$svc")"
      [ -n "$st" ] || continue
      if [ "$statuses" != " " ]; then
        case "$statuses" in *" $st "*) ;; *) continue ;; esac
      elif [ "$all" -eq 0 ]; then
        [ "$st" = running ] || continue
      fi
      if [ -z "$fmt" ]; then
        echo "stub$(printf '%s' "$svc" | cksum | cut -d' ' -f1)"
      else
        # A real `--format` renders the template's literal text around the placeholder, so
        # `--format ' {{.Service}}'` prints a leading space. Flattening that to the bare
        # service name would let a caller's template be wrong without anything noticing.
        printf '%s%s%s\n' "${fmt%%\{\{.Service\}\}*}" "$svc" "${fmt#*\{\{.Service\}\}}"
      fi
    done
    exit 0
    ;;
  exec)
    # postgres readiness and the drop/create. Only the text matters to the assertions.
    echo "PostgreSQL 17.0"
    exit "${STUB_EXEC_STATUS:-0}"
    ;;
  create)
    # A created container is not running: `create garage` gives the later `ps -aq` a container
    # and the stop in step 1 something to stop, without starting anything.
    for svc in "$@"; do
      case "$svc" in -*) continue ;; esac
      services | grep -qx "$svc" || continue
      [ -n "$(state_of "$svc")" ] || set_state "$svc" created
    done
    exit 0
    ;;
  up|down|restart|logs)
    # `up -d postgres` must leave something for the later `ps -aq`.
    for svc in "$@"; do
      case "$svc" in -*) continue ;; esac
      services | grep -qx "$svc" || continue
      set_state "$svc" running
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
  "objectStore": "",
  "garageMetaVolume": "",
  "garageDataVolume": "",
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
  : > "$work/state"
  for svc in $running_services; do echo "$svc running" >> "$work/state"; done
  echo "$name" > "$work/case"
  env -i PATH="$work/bin:$PATH" \
    HOME="$work" \
    STUB_LOG="$work/log" \
    STUB_SERVICES="$services_list" \
    STUB_STATE="$work/state" \
    STUB_REFUSE_STOP="${STUB_REFUSE_STOP:-}" \
    STUB_UNSTOPPABLE="${STUB_UNSTOPPABLE:-}" \
    STUB_UNSTOPPABLE_STATE="${STUB_UNSTOPPABLE_STATE:-running}" \
    STUB_CONFIG_STATUS="${STUB_CONFIG_STATUS:-0}" \
    STUB_PS_STATUS="${STUB_PS_STATUS:-0}" \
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
  else fail=$((fail + 1)); echo "FAIL - $desc"; echo "       case=$(cat "$work/case" 2>/dev/null) status=$(cat "$work/status" 2>/dev/null)"; sed 's/^/       | /' "$work/out"; fi
}

grep_log() { grep -Eq "$1" "$work/log"; }
out_has() { grep -q "$1" "$work/out"; }
log_has() { grep -q "$1" "$work/log"; }

# --- 1. The happy path, and the regression it pins -------------------------
# All three writers are running. caddy is in the service list here, so the "absent caddy"
# tolerance below is exercised separately.
STUB_REFUSE_STOP="" STUB_UNSTOPPABLE=""
run_restore happy "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "happy path exits 0" test "$(cat "$work/status")" -eq 0
check "stops cadre-relay, the name the compose file actually has" grep_log "stop cadre-relay"
check "stops cadre-api too, which the old script never stopped" grep_log "stop cadre-api"
check "stops cadre-registry when its profile is present" grep_log "stop cadre-registry"
check "still stops caddy" grep_log "stop caddy"
check "does not stop a service called 'relay'" bash -c "! grep -Eq 'stop relay(\$| )' '$work/log'"
check "asks docker for the compose service list rather than assuming names" grep_log "config --services"
check "reaches the drop" out_has "recreating the database"
# Order, not just presence: every writer's `stop` and the guard's `ps` come before the DROP.
stops_before_drop() {
  local drop last_stop guard
  drop="$(grep -n 'DROP DATABASE' "$work/log" | head -1 | cut -d: -f1)"
  last_stop="$(grep -nE ' stop cadre-(relay|api|registry)$' "$work/log" | tail -1 | cut -d: -f1)"
  guard="$(grep -n ' ps --status running --status restarting -q cadre-relay cadre-api cadre-registry$' "$work/log" | head -1 | cut -d: -f1)"
  [ -n "$drop" ] && [ -n "$last_stop" ] && [ -n "$guard" ] && [ "$last_stop" -lt "$guard" ] && [ "$guard" -lt "$drop" ]
}
check "stops both writers, then checks them, then drops - in that order" stops_before_drop
check "logs that it stopped the writers by the derived names" out_has "stopping cadre-relay cadre-api cadre-registry and caddy"

# --- 2. The guard is an assertion ------------------------------------------
# cadre-api answers `stop` successfully and stays up: the exact shape of the original
# defect, where the guard could not tell a running container from a stopped one.
STUB_UNSTOPPABLE="cadre-api"
run_restore unstoppable "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses when a writer survives 'compose stop' (non-zero exit)" test "$(cat "$work/status")" -ne 0
check "says which writers are still up, by service name" out_has "postgres writers are still up after 'compose stop cadre-relay cadre-api cadre-registry': cadre-api"
check "never reaches the database drop" bash -c "! grep -q 'recreating the database' '$work/out'"

# Same, but the survivor is crash-looping: `restarting`, not `running`, between attempts.
STUB_UNSTOPPABLE_STATE="restarting"
run_restore restarting "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses when a writer is left restarting rather than running" test "$(cat "$work/status")" -ne 0
check "never reaches the database drop with a restarting writer" bash -c "! grep -q 'recreating the database' '$work/out'"
STUB_UNSTOPPABLE="" STUB_UNSTOPPABLE_STATE=""

# --- 3. A stop that fails while the service exists is not swallowed --------
STUB_REFUSE_STOP="cadre-relay"
run_restore refuse "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses when 'compose stop cadre-relay' itself fails" test "$(cat "$work/status")" -ne 0
check "reports the stop failure instead of swallowing it" out_has "compose stop cadre-relay failed"
check "never reaches the database drop" bash -c "! grep -q 'recreating the database' '$work/out'"
STUB_REFUSE_STOP=""

# --- 4. A truly absent optional service is still tolerated -----------------
# caddy behind a profile: `compose stop caddy` fails with "no such service", which is the
# benign case the original `|| true` was there for. It must not abort the restore.
no_caddy="$(printf '%s\n' $services_list | grep -vx caddy | tr '\n' ' ')"
saved="$services_list"; services_list="$no_caddy"
run_restore no-caddy "cadre-api cadre-relay postgres redis garage garage-init"
check "restores with no caddy service in the project" test "$(cat "$work/status")" -eq 0
check "says caddy was skipped rather than silently ignoring the failure" out_has "not services in this project, skipped: caddy"
services_list="$saved"

# --- 5. A rename fails loudly, before anything is stopped ------------------
renamed="$(printf '%s\n' $services_list | sed 's/^cadre-relay$/cadre-relayd/' | tr '\n' ' ')"
services_list="$renamed"
run_restore rename "caddy cadre-api cadre-relayd postgres redis garage garage-init"
check "refuses when a writer is not a service in this project" test "$(cat "$work/status")" -ne 0
check "names the missing service and points at the list to update" out_has "'cadre-relay' is not a service in this compose project"
check "stops nothing at all when the name is wrong" bash -c "! grep -Eq 'stop ' '$work/log'"
check "never reaches the database drop" bash -c "! grep -q 'recreating the database' '$work/out'"
# Without --yes: the rename is refused before the operator is asked to confirm, so nobody
# types 'restore' into a script that was never going to be able to do it safely.
RESTORE_FLAGS="" run_restore rename-prompt "caddy cadre-api cadre-relayd postgres redis garage garage-init"
check "refuses a renamed writer before the confirmation prompt" bash -c "! grep -q \"Type 'restore'\" '$work/out' && grep -q \"'cadre-relay' is not a service\" '$work/out'"
services_list="$saved"

# --- 5b. Docker itself failing is a refusal, never a pass --------------------
STUB_CONFIG_STATUS=1
run_restore config-fails "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses when 'compose config --services' fails" test "$(cat "$work/status")" -ne 0
check "says it could not read the service list" out_has "could not read the service list"
check "stops nothing when the service list is unreadable" bash -c "! grep -Eq ' stop ' '$work/log'"
STUB_CONFIG_STATUS=0

STUB_PS_STATUS=1
run_restore ps-fails "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses when the running-writers query itself fails" test "$(cat "$work/status")" -ne 0
check "says it could not query the writers" out_has "could not query whether the writers are running"
check "never reaches the database drop when ps fails" bash -c "! grep -q 'recreating the database' '$work/out'"
STUB_PS_STATUS=0

# --- 5c. Objects in the backup (#782, #997) ---------------------------------
# add_to_manifest <file...>: put each file beside postgres.dump in the manifest, checksummed.
add_to_manifest() {
  cp "$work/manifest.saved" "$work/backup/manifest.json"
  local f fsha
  for f in "$@"; do
    fsha="$(sha "$work/backup/$f")"
    sed -i.bak "s|\"postgres.dump\": { \"bytes\": 0, \"sha256\": \"\([0-9a-f]*\)\" }|\"postgres.dump\": { \"bytes\": 0, \"sha256\": \"\\1\" },\\
    \"$f\": { \"bytes\": 20, \"sha256\": \"$fsha\" }|" "$work/backup/manifest.json"
  done
  rm -f "$work/backup/manifest.json.bak"
}
cp "$work/backup/manifest.json" "$work/manifest.saved"
no_garage="$(printf '%s\n' $services_list | grep -vx garage | grep -vx garage-init | tr '\n' ' ')"

# A data file this restore.sh does not know - another object store's volume, another version's
# layout - refused first: before the prompt, before any stop. Restoring the rest would replace
# the database under objects that are not there.
printf 'not really a tarball' > "$work/backup/other-store-data.tar.gz"
add_to_manifest other-store-data.tar.gz
RESTORE_FLAGS="" run_restore unknown-store "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses a backup carrying a data file it does not restore" test "$(cat "$work/status")" -ne 0
check "names the file and says nothing was touched" out_has "carries 'other-store-data.tar.gz', which this restore.sh does not restore"
check "refuses before the confirmation prompt" bash -c "! grep -q \"Type 'restore'\" '$work/out'"
check "stops nothing when it refuses an unknown data file" bash -c "! grep -Eq ' stop ' '$work/log'"
# The manifest entry alone is enough: a tarball lost in transit is still a store this cannot restore.
rm -f "$work/backup/other-store-data.tar.gz"
run_restore unknown-store-manifest-only "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses on the manifest entry even with the tarball missing" out_has "carries 'other-store-data.tar.gz'"
# However the manifest is indented: a tab-indented entry must not hide the file.
sed -i.bak 's/^    "other-store-data.tar.gz":/\t"other-store-data.tar.gz":/' "$work/backup/manifest.json" && rm -f "$work/backup/manifest.json.bak"
run_restore unknown-store-tab-indented "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses a tab-indented manifest entry too" out_has "carries 'other-store-data.tar.gz'"
cp "$work/manifest.saved" "$work/backup/manifest.json"
# And the file alone: a tarball on disk that the manifest does not list.
printf 'not really a tarball' > "$work/backup/other-store-data.tar.gz"
run_restore unknown-store-file-only "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses on the file even without a manifest entry" out_has "carries 'other-store-data.tar.gz'"
rm -f "$work/backup/other-store-data.tar.gz"
# A symlinked tarball counts as a file.
printf 'not really a tarball' > "$work/elsewhere.tar.gz"
ln -s "$work/elsewhere.tar.gz" "$work/backup/other-store-data.tar.gz"
run_restore unknown-store-symlink "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses a symlinked tarball too" out_has "carries 'other-store-data.tar.gz'"
rm -f "$work/backup/other-store-data.tar.gz" "$work/elsewhere.tar.gz"
# A name with a space cannot pass as two known names.
printf 'x' > "$work/backup/postgres.dump caddy-data.tar.gz"
run_restore unknown-store-spaced "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses a file whose name only contains known names" out_has "carries 'postgres.dump caddy-data.tar.gz'"
rm -f "$work/backup/postgres.dump caddy-data.tar.gz"
# A stray file that is not data (a note beside the backup) is not something to refuse.
printf 'restored from offsite on a Tuesday\n' > "$work/backup/NOTES.txt"
run_restore stray-note "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "does not refuse a non-data file" bash -c "! grep -q 'does not restore' '$work/out'"
rm -f "$work/backup/NOTES.txt"

# Garage's two tarballs, no garage service in the project: refused by name, before the prompt,
# not on compose's bare "no such service" from `create garage` after the database is gone.
printf 'not really a tarball' > "$work/backup/garage-meta.tar.gz"
printf 'not really a tarball' > "$work/backup/garage-data.tar.gz"
add_to_manifest garage-meta.tar.gz garage-data.tar.gz
services_list="$no_garage"
RESTORE_FLAGS="" run_restore objects-no-garage "caddy cadre-api cadre-relay postgres redis"
check "refuses a backup with objects when the project has no garage service" test "$(cat "$work/status")" -ne 0
check "says why, and names the profile that fixes it" out_has "has no garage service. The object store is opt-in: set COMPOSE_PROFILES=s3 and CADRE_S3=true"
check "refuses before the confirmation prompt, here too" bash -c "! grep -q \"Type 'restore'\" '$work/out'"
check "stops nothing when it refuses for want of garage" bash -c "! grep -Eq ' stop ' '$work/log'"
services_list="$saved"

# The same backup with garage in the project gets past that check to the garage step. (It goes
# no further here: the stub has no `docker inspect`, so the volumes never resolve.)
run_restore objects-with-garage "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "a backup with objects gets past the check when the project has garage" out_has "resolving the garage volumes"
check "and is not refused for want of a garage service" bash -c "! grep -q 'has no garage service' '$work/out'"
check "and restores both garage volumes" bash -c "grep -q 'replacing stub-garage-meta' '$work/out' && grep -q 'replacing stub-garage-data' '$work/out'"
check "stopping garage before the database is dropped" bash -c "awk '/compose .* stop garage/{s=NR} /DROP DATABASE/{d=NR} END{exit !(s && d && s<d)}' '$work/log'"

# A Garage that reports stopped but is still up must be refused before the database is touched.
STUB_UNSTOPPABLE="garage" run_restore garage-unstoppable "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses a restore while garage is still up after stop" out_has "garage is still up after 'compose stop garage'"
check "before the database is dropped" bash -c "! grep -q 'DROP DATABASE' '$work/log'"
check "and before either volume is replaced" bash -c "! grep -q 'replacing stub-garage' '$work/out'"
STUB_REFUSE_STOP="garage" run_restore garage-stop-fails "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses when compose stop garage fails" out_has "compose stop garage failed; refusing to restore under a running Garage"
check "also before the database is dropped" bash -c "! grep -q 'DROP DATABASE' '$work/log'"

# Half a store is refused: the index without its blocks, or the reverse.
add_to_manifest garage-meta.tar.gz
rm -f "$work/backup/garage-data.tar.gz"
run_restore half-garage "caddy cadre-api cadre-relay postgres redis garage garage-init"
check "refuses a backup with only one of the two garage tarballs" out_has "they are one object store and are restored together or not at all"
cp "$work/manifest.saved" "$work/backup/manifest.json"
rm -f "$work/backup/garage-meta.tar.gz" "$work/backup/garage-data.tar.gz"

# --- 6. The real compose file still has the writers ------------------------
# The list above is derived from deploy/docker-compose.yml, so this is the assertion that
# `cadre-relay` and `cadre-api` are still what this deployment calls them.
check "docker-compose.yml still declares cadre-relay" bash -c "printf '%s\n' $services_list | grep -qx cadre-relay"
check "docker-compose.yml still declares cadre-api" bash -c "printf '%s\n' $services_list | grep -qx cadre-api"
check "docker-compose.yml no longer declares a bare 'relay'" bash -c "! printf '%s\n' $services_list | grep -qx relay"

echo
echo "restore.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
