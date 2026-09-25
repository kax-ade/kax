#!/usr/bin/env bash
#
# Test for docker-compose.yml's archive-storage switch (#782): MinIO is opt-in, and a
# half-enabled configuration refuses to start. It runs `docker compose config`, which needs
# the compose CLI but **no daemon**: it pulls nothing and starts nothing.
#
#   deploy/archive-guard.test.sh
#   CADRE_COMPOSE_BIN=/path/to/docker-compose deploy/archive-guard.test.sh   # standalone binary
#
# It is not in `pnpm test:deploy`, because the runners that job uses have no compose plugin.
# `.github/workflows/deploy-drill.yml` runs it, since that job installs a pinned compose. It
# fails rather than skips when compose is missing: a guard nobody runs is how a pinned tag
# rotted for a year.
#
# The cases are the configurations an operator can reach from a .env:
#
#   S3_*   CADRE_MINIO   COMPOSE_PROFILES   expected
#   unset  unset         unset              starts without minio (the alpha default)
#   any    unset         any                refused by x-archive-guard, naming the variable
#   set    true          no `minio`         refused: cadre-relay needs the disabled minio
#   set    true          minio              starts with minio, relay waits on it
#
# plus two more: the unedited .env.example passes, and the dev and drill overrides still
# leave minio out by default.

set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here" || exit 1

if [ -n "${CADRE_COMPOSE_BIN:-}" ]; then
  compose_cmd=("$CADRE_COMPOSE_BIN")
else
  compose_cmd=(docker compose)
fi
"${compose_cmd[@]}" version >/dev/null 2>&1 \
  || { echo "archive-guard.test.sh: no compose CLI (tried: ${compose_cmd[*]}); set CADRE_COMPOSE_BIN" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
pass=0
fail=0

# The one variable docker-compose.yml itself requires, and nothing else: every case below adds
# only what it is about.
printf 'REDIS_PASSWORD=0123456789abcdef0123456789abcdef\n' > "$work/base.env"

# render <case> <files> [VAR=value...]: `config` with a clean environment, so a variable
# exported in the caller's shell cannot leak into a case.
render() {
  local name="$1" files="$2"; shift 2
  echo "$name" > "$work/case"
  # DOCKER_CONFIG/DOCKER_HOST/DOCKER_CONTEXT survive the clean environment: deploy-drill.yml
  # installs compose as a plugin under its own DOCKER_CONFIG, and without it `docker compose`
  # is an unknown command there (the first dispatch of this test failed exactly so).
  # shellcheck disable=SC2086  # $files is a flag list, split on purpose
  env -i PATH="$PATH" HOME="${HOME:-$work}" \
    ${DOCKER_CONFIG:+DOCKER_CONFIG="$DOCKER_CONFIG"} \
    ${DOCKER_HOST:+DOCKER_HOST="$DOCKER_HOST"} \
    ${DOCKER_CONTEXT:+DOCKER_CONTEXT="$DOCKER_CONTEXT"} \
    "$@" \
    "${compose_cmd[@]}" --env-file "${ENV_FILE:-$work/base.env}" -p cadre-guard-test $files config \
    > "$work/out" 2> "$work/err"
  echo $? > "$work/status"
}

check() {  # check <description> <condition...>
  local desc="$1"; shift
  if "$@"; then pass=$((pass + 1)); echo "ok   - $desc"
  else fail=$((fail + 1)); echo "FAIL - $desc"; echo "       case=$(cat "$work/case") status=$(cat "$work/status")"
    sed 's/^/       | /' "$work/err" | grep -v 'level=warning' | head -5; fi
}
ok() { [ "$(cat "$work/status")" -eq 0 ]; }
refused() { [ "$(cat "$work/status")" -ne 0 ]; }
err_has() { grep -qF "$1" "$work/err"; }
# The top-level service keys of the rendered config, one per line. Empty on a failed render,
# so every no_minio below is paired with `ok`, and every `refused` with the message expected.
services() { awk '/^services:/{s=1;next} /^[^ ]/{s=0} s && /^  [a-z][a-z0-9-]*:$/{sub(/^  /,"");sub(/:$/,"");print}' "$work/out"; }
has_minio() { services | grep -qx minio; }
no_minio() { ! has_minio; }
# `config --services`, which is what backup.sh and restore.sh actually ask compose, rather than
# the rendered YAML. It is the profile-filtered list they decide on.
services_cmd() {  # services_cmd [VAR=value...]
  env -i PATH="$PATH" HOME="${HOME:-$work}" \
    ${DOCKER_CONFIG:+DOCKER_CONFIG="$DOCKER_CONFIG"} \
    ${DOCKER_HOST:+DOCKER_HOST="$DOCKER_HOST"} \
    ${DOCKER_CONTEXT:+DOCKER_CONTEXT="$DOCKER_CONTEXT"} \
    "$@" \
    "${compose_cmd[@]}" --env-file "${ENV_FILE:-$work/base.env}" -p cadre-guard-test -f docker-compose.yml \
    config --services 2>/dev/null
}
services_lists_minio() { services_cmd "$@" | grep -qx minio; }
services_omits_minio() { local list; list="$(services_cmd "$@")" && [ -n "$list" ] && ! printf '%s\n' "$list" | grep -qx minio; }
# cadre-relay's `depends_on.minio.required`, as compose rendered it.
relay_minio_required() {
  awk '
    /^  cadre-relay:$/ {r=1; next}
    r && /^  [a-z]/ {r=0}
    r && /^      minio:$/ {m=1; next}
    m && /^      [a-z]/ {m=0}
    m && /required:/ {print $2; exit}
  ' "$work/out" | grep -qx "$1"
}

base="-f docker-compose.yml"

# --- 1. The default: no S3, no switch ---------------------------------------------------
render default "$base"
check "the default stack renders" ok
# Every later case compares against this one. If compose cannot render the default at all (no
# plugin, a bad env), the refusals below would pass on any error, so stop here instead.
if ! ok; then
  echo "archive-guard.test.sh: compose could not render the default stack; refusing to report the rest" >&2
  sed 's/^/       | /' "$work/err" >&2
  exit 1
fi
check "config --services omits minio by default" services_omits_minio
check "and does not include minio" no_minio
check "and cadre-relay's edge to minio is not required" relay_minio_required false

# --- 2. The upgrade case: S3 configured, switch absent ---------------------------------
for var in S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY S3_BUCKET; do
  render "upgrade-$var" "$base" "$var=configured-value"
  check "$var alone, without CADRE_MINIO, is refused" refused
  check "naming $var and the switch" err_has "$var is set, so archive storage is on, but CADRE_MINIO is not"
done
# The profile alone does not satisfy the guard either: CADRE_MINIO is what it asks for.
render upgrade-profile-only "$base" S3_BUCKET=cadre-archives COMPOSE_PROFILES=minio
check "S3 with the profile but without CADRE_MINIO is still refused" refused
check "by the guard, naming S3_BUCKET" err_has "S3_BUCKET is set, so archive storage is on, but CADRE_MINIO is not"
# The guard reads the env file as well as the shell, since that is where an old .env has it.
printf 'S3_BUCKET=cadre-archives\n' >> "$work/base.env"
render upgrade-from-file "$base"
check "S3_BUCKET in the env file, without CADRE_MINIO, is refused" refused
check "naming the variable from the file" err_has "S3_BUCKET is set"
printf 'REDIS_PASSWORD=0123456789abcdef0123456789abcdef\n' > "$work/base.env"

# --- 3. Switch on, profile off ----------------------------------------------------------
render switch-no-profile "$base" S3_BUCKET=cadre-archives CADRE_MINIO=true
check "CADRE_MINIO=true without the minio profile is refused" refused
check "because cadre-relay then requires minio" err_has 'service "cadre-relay" depends on undefined service "minio"'
render switch-other-profile "$base" S3_BUCKET=cadre-archives CADRE_MINIO=true COMPOSE_PROFILES=turn
check "a different profile does not count" refused
check "and is refused as the missing dependency" err_has 'service "cadre-relay" depends on undefined service "minio"'
# `--profile` on the command line *replaces* COMPOSE_PROFILES rather than adding to it, which
# is why deploy/README.md says to join profiles with a comma in .env.
render cli-profile-replaces "$base --profile proxy" S3_BUCKET=cadre-archives CADRE_MINIO=true COMPOSE_PROFILES=minio
check "--profile on the command line drops COMPOSE_PROFILES=minio (documented trap)" err_has 'depends on undefined service "minio"'
render comma-joined "$base" S3_BUCKET=cadre-archives CADRE_MINIO=true COMPOSE_PROFILES=proxy,minio
check "COMPOSE_PROFILES=proxy,minio keeps minio" has_minio

# --- 4. Fully enabled -------------------------------------------------------------------
render enabled "$base" S3_ACCESS_KEY_ID=k S3_SECRET_ACCESS_KEY=s S3_BUCKET=cadre-archives \
  CADRE_MINIO=true COMPOSE_PROFILES=minio
check "S3 + CADRE_MINIO=true + COMPOSE_PROFILES=minio renders" ok
check "and includes minio" has_minio
check "and cadre-relay's edge to minio is required" relay_minio_required true
# The same, all from the env file: deploy/README.md tells operators to put COMPOSE_PROFILES in
# .env rather than pass --profile, so the file has to activate the profile, not only interpolate.
printf 'S3_ACCESS_KEY_ID=k\nS3_SECRET_ACCESS_KEY=s\nS3_BUCKET=cadre-archives\nCOMPOSE_PROFILES=minio\nCADRE_MINIO=true\n' >> "$work/base.env"
render enabled-from-file "$base"
check "enabled entirely from the env file renders" ok
check "and the env file's COMPOSE_PROFILES activates minio" has_minio
check "and the env file's CADRE_MINIO makes the edge required" relay_minio_required true
check "and config --services lists minio, as backup.sh will see it" services_lists_minio
printf 'REDIS_PASSWORD=0123456789abcdef0123456789abcdef\n' > "$work/base.env"

# --- 5. The unedited example, and the overrides -----------------------------------------
ENV_FILE="$here/.env.example" render example "$base"
check "an unedited .env.example passes the guard (archives off by default)" ok
check "and brings up no minio" no_minio

render dev "$base -f docker-compose.dev.yml"
check "the dev override renders without minio by default" ok
check "the dev override does not put minio back" no_minio

render drill "$base -f docker-compose.dev.yml -f docker-compose.drill.yml"
check "the drill overrides render without minio" ok
check "the drill does not put minio back" no_minio

echo
echo "archive-guard.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
