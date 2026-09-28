#!/usr/bin/env bash
#
# Test for docker-compose.yml's archive-storage switch (#782, #997): the bundled object store
# (Garage) is opt-in, a half-enabled configuration refuses to start, and an .env from the MinIO
# era is refused with the rename. It runs `docker compose config`, which needs the compose CLI
# but **no daemon**: it pulls nothing and starts nothing.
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
#   S3_*   CADRE_S3  GARAGE_*  COMPOSE_PROFILES  expected
#   unset  unset     unset     unset             starts without garage (the default)
#   any    unset     any       any               refused by x-archive-guard, naming the variable
#   set    true      missing   s3                refused by x-garage-guard, naming the secret
#   set    true      set       no `s3`           refused: cadre-relay needs the disabled garage-init
#   set    true      set       s3                starts with garage + garage-init, relay waits
#
# plus: CADRE_MINIO in any .env is refused with the rename; the unedited .env.example passes; the
# dev and drill overrides still leave garage out by default.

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
secrets=(GARAGE_RPC_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
         GARAGE_ADMIN_TOKEN=an-admin-token-that-is-at-least-32-chars)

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
# so every no_garage below is paired with `ok`, and every `refused` with the message expected.
services() { awk '/^services:/{s=1;next} /^[^ ]/{s=0} s && /^  [a-z][a-z0-9-]*:$/{sub(/^  /,"");sub(/:$/,"");print}' "$work/out"; }
has_garage() { services | grep -qx garage && services | grep -qx garage-init; }
no_garage() { ! services | grep -qx garage && ! services | grep -qx garage-init; }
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
services_lists_garage() { local list; list="$(services_cmd "$@")" && printf '%s\n' "$list" | grep -qx garage; }
services_omits_garage() { local list; list="$(services_cmd "$@")" && [ -n "$list" ] && ! printf '%s\n' "$list" | grep -qx garage; }
# `depends_on.garage-init.required` of <service>, as compose rendered it.
edge_required() {  # edge_required <service> <true|false>
  awk -v svc="  $1:" '
    $0 == svc {r=1; next}
    r && /^  [a-z]/ {r=0}
    r && /^      garage-init:$/ {m=1; next}
    m && /^      [a-z]/ {m=0}
    m && /required:/ {print $2; exit}
  ' "$work/out" | grep -qx "$2"
}
condition_is() {  # condition_is <service> <condition>
  awk -v svc="  $1:" '
    $0 == svc {r=1; next}
    r && /^  [a-z]/ {r=0}
    r && /^      garage-init:$/ {m=1; next}
    m && /^      [a-z]/ {m=0}
    m && /condition:/ {print $2; exit}
  ' "$work/out" | grep -qx "$2"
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
check "config --services omits garage by default" services_omits_garage
check "and does not include garage or garage-init" no_garage
check "and cadre-relay's edge to garage-init is not required" edge_required cadre-relay false
check "the default does not ask for Garage's secrets" ok

# --- 2. S3 configured, switch absent ----------------------------------------------------
for var in S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY S3_BUCKET; do
  render "upgrade-$var" "$base" "$var=configured-value"
  check "$var alone, without CADRE_S3, is refused" refused
  check "naming $var and the switch" err_has "$var is set, so archive storage is on, but CADRE_S3 is not"
done
# The profile alone does not satisfy the guard either: CADRE_S3 is what it asks for.
render profile-only "$base" S3_BUCKET=cadre-archives COMPOSE_PROFILES=s3 "${secrets[@]}"
check "S3 with the profile but without CADRE_S3 is still refused" refused
check "by the guard, naming S3_BUCKET" err_has "S3_BUCKET is set, so archive storage is on, but CADRE_S3 is not"
# The guard reads the env file as well as the shell.
printf 'S3_BUCKET=cadre-archives\n' >> "$work/base.env"
render from-file "$base"
check "S3_BUCKET in the env file, without CADRE_S3, is refused" refused
check "naming the variable from the file" err_has "S3_BUCKET is set"
printf 'REDIS_PASSWORD=0123456789abcdef0123456789abcdef\n' > "$work/base.env"

# --- 3. The MinIO era: CADRE_MINIO in any form is refused with the rename --------------------
render minio-era "$base" S3_BUCKET=cadre-archives CADRE_MINIO=true COMPOSE_PROFILES=minio
check "an .env with CADRE_MINIO=true is refused" refused
check "naming the replacement and the migration" err_has "CADRE_MINIO is set, but MinIO was replaced by Garage (#997)"
render minio-era-false "$base" CADRE_MINIO=false
check "even CADRE_MINIO=false is refused (the setting is gone either way)" refused
check "by the same message" err_has "Migrating from MinIO to Garage"

# --- 4. Switch on, secrets missing --------------------------------------------------------
render no-rpc-secret "$base" S3_ACCESS_KEY_ID=cadre-archive-key S3_SECRET_ACCESS_KEY=s3-secret-0123456789 \
  S3_BUCKET=cadre-archives CADRE_S3=true COMPOSE_PROFILES=s3 \
  GARAGE_ADMIN_TOKEN=an-admin-token-that-is-at-least-32-chars
check "CADRE_S3=true without GARAGE_RPC_SECRET is refused" refused
check "naming GARAGE_RPC_SECRET and how to make one" err_has "GARAGE_RPC_SECRET is required: openssl rand -hex 32"
render no-admin-token "$base" S3_ACCESS_KEY_ID=cadre-archive-key S3_SECRET_ACCESS_KEY=s3-secret-0123456789 \
  S3_BUCKET=cadre-archives CADRE_S3=true COMPOSE_PROFILES=s3 \
  GARAGE_RPC_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
check "CADRE_S3=true without GARAGE_ADMIN_TOKEN is refused" refused
check "naming GARAGE_ADMIN_TOKEN" err_has "GARAGE_ADMIN_TOKEN is required"
# CADRE_S3=false is "the bundled store is off", said out loud. It must not demand Garage's secrets
# (compose cannot compare values, so the guard is keyed on an S3 key being set as well).
render explicitly-off "$base" CADRE_S3=false
check "CADRE_S3=false alone renders, asking for no Garage secret" ok
check "and brings up no garage" no_garage

# --- 5. Switch on, profile off ----------------------------------------------------------
render switch-no-profile "$base" S3_BUCKET=cadre-archives CADRE_S3=true "${secrets[@]}"
check "CADRE_S3=true without the s3 profile is refused" refused
check "because cadre-relay then requires garage-init" err_has 'depends on undefined service "garage-init"'
render switch-other-profile "$base" S3_BUCKET=cadre-archives CADRE_S3=true COMPOSE_PROFILES=turn "${secrets[@]}"
check "a different profile does not count" refused
check "and is refused as the missing dependency" err_has 'depends on undefined service "garage-init"'
# `--profile` on the command line *replaces* COMPOSE_PROFILES rather than adding to it, which
# is why deploy/README.md says to join profiles with a comma in .env.
render cli-profile-replaces "$base --profile proxy" S3_BUCKET=cadre-archives CADRE_S3=true COMPOSE_PROFILES=s3 "${secrets[@]}"
check "--profile on the command line drops COMPOSE_PROFILES=s3 (documented trap)" err_has 'depends on undefined service "garage-init"'
render comma-joined "$base" S3_BUCKET=cadre-archives CADRE_S3=true COMPOSE_PROFILES=proxy,s3 "${secrets[@]}"
check "COMPOSE_PROFILES=proxy,s3 keeps garage" has_garage

# --- 6. Fully enabled -------------------------------------------------------------------
render enabled "$base" S3_ACCESS_KEY_ID=cadre-archive-key S3_SECRET_ACCESS_KEY=s3-secret-0123456789 \
  S3_BUCKET=cadre-archives CADRE_S3=true COMPOSE_PROFILES=s3 "${secrets[@]}"
check "S3 + CADRE_S3=true + COMPOSE_PROFILES=s3 + secrets renders" ok
check "and includes garage and garage-init" has_garage
check "and cadre-relay's edge to garage-init is required" edge_required cadre-relay true
check "and cadre-relay waits for garage-init to finish, not just start" condition_is cadre-relay service_completed_successfully
check "and points cadre-relay at garage:3900" grep -qF 'S3_ENDPOINT: http://garage:3900' "$work/out"
check "and no rendered service is minio" bash -c "! awk '/^services:/{s=1;next} /^[^ ]/{s=0} s' '$work/out' | grep -qi minio"
check "and garage publishes no port" bash -c "! awk '/^  garage:\$/{g=1;next} /^  [a-z]/{g=0} g' '$work/out' | grep -q '^    ports:'"
render enabled-registry "$base" S3_ACCESS_KEY_ID=cadre-archive-key S3_SECRET_ACCESS_KEY=s3-secret-0123456789 \
  S3_BUCKET=cadre-archives CADRE_S3=true COMPOSE_PROFILES=s3,registry "${secrets[@]}"
check "with the registry profile too, it renders" ok
check "and cadre-registry waits for garage-init as well" edge_required cadre-registry true
# The same, all from the env file: deploy/README.md tells operators to put COMPOSE_PROFILES in
# .env rather than pass --profile, so the file has to activate the profile, not only interpolate.
{ printf 'S3_ACCESS_KEY_ID=cadre-archive-key\nS3_SECRET_ACCESS_KEY=s3-secret-0123456789\nS3_BUCKET=cadre-archives\n'
  printf 'COMPOSE_PROFILES=s3\nCADRE_S3=true\n'; printf '%s\n' "${secrets[@]}"; } >> "$work/base.env"
render enabled-from-file "$base"
check "enabled entirely from the env file renders" ok
check "and the env file's COMPOSE_PROFILES activates garage" has_garage
check "and the env file's CADRE_S3 makes the edge required" edge_required cadre-relay true
check "and config --services lists garage, as backup.sh will see it" services_lists_garage
printf 'REDIS_PASSWORD=0123456789abcdef0123456789abcdef\n' > "$work/base.env"

# --- 7. The unedited example, and the overrides -----------------------------------------
ENV_FILE="$here/.env.example" render example "$base"
check "an unedited .env.example passes the guard (archives off by default)" ok
check "and brings up no garage" no_garage

render dev "$base -f docker-compose.dev.yml"
check "the dev override renders without garage by default" ok
check "the dev override does not put garage back" no_garage

render drill "$base -f docker-compose.dev.yml -f docker-compose.drill.yml"
check "the drill overrides render without garage" ok
check "the drill does not put garage back" no_garage

echo
echo "archive-guard.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
