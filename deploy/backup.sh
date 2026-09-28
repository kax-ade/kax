#!/usr/bin/env bash
#
# Backs up the stateful volumes of the CADRE stack: the Postgres database and the Garage
# object store's two volumes (issue #6; Garage replaced MinIO in #997). Caddy's certificate
# volume is included when it exists, because losing it is a rate-limit problem rather than a
# data-loss one - see below.
#
# Run it against a *running* stack. Postgres needs no downtime; Garage is stopped for the few
# seconds its two volumes take to tar and started again (see "Why Garage is stopped" below).
#
#   deploy/backup.sh                       # -> deploy/backups/<UTC timestamp>/
#   CADRE_BACKUP_DIR=/srv/cadre-backups deploy/backup.sh
#   CADRE_COMPOSE_FILES="-f docker-compose.yml -f docker-compose.dev.yml" deploy/backup.sh
#
# ## Why Postgres is dumped *before* the object store, and why that is not arbitrary
#
# The two stores are not independent: `ArchiveChunk` rows in Postgres point at objects in the
# object store by `objectKey`, and `ArchiveKeyWrap` rows hold the only copy of the key that
# opens them. (The registry's `plugin_asset` rows point at its bucket the same way, and are
# written the same way round: bytes first, row second.) A backup is two snapshots taken at different instants, so one of the two possible
# skews has to be chosen deliberately.
#
# The relay writes a chunk in three steps: register the row
# (`POST /archives/{sessionId}/chunks`), PUT the ciphertext to the presigned URL, then
# confirm the row (`PUT /archives/{sessionId}/chunks/{index}`). So `confirmed = true`
# implies the object already exists. Dumping Postgres at T1 and the store at T2 > T1 therefore
# gives: every *confirmed* chunk in the dump has its ciphertext in the tarball, and the
# skew shows up only as (a) unconfirmed rows whose upload had not landed by T1 - which the
# relay's GC sweeps anyway - and (b) objects with no row, which are invisible orphans.
#
# The reverse order produces the failure that matters: a chunk confirmed between T2 and T1
# would be a *confirmed* row pointing at ciphertext no snapshot contains, which is
# indistinguishable from corruption at read time. `sweepExpiredArchives` in
# services/api/internal/relay/archive_gc.go makes the same trade in the same direction.
#
# Ordering does not cover the mirror-image race: an object *deleted* between T1 and T2
# leaves the dump holding a row for ciphertext the tarball does not have. Only two things
# in the relay delete objects, both in services/api/internal/relay/archive_gc.go and both benign
# here: `sweepUnconfirmedChunks` (rows that were never readable) and `sweepExpiredArchives`
# (archives already past their workspace's retention window - data the deployment had
# decided to forget). There is no archive-delete route. A bucket lifecycle rule *you*
# configure is outside that argument, so do not put one on this bucket.
#
# ## Why a tarball of the volumes, and why Garage is stopped for it
#
# A storage-independent copy (`rclone sync` against the S3 API) would be the better artefact for
# moving to another store, and deploy/README.md's migration section uses exactly that. For a
# *backup* the volume tar wins: it needs no image the stack does not already run, and it restores
# the store as it was - layout, key, buckets and all - rather than objects that then need a store
# provisioned around them.
#
# Garage keeps its metadata (buckets, keys, the object index) in a SQLite database under
# garage-meta, and the object bytes as content-addressed blocks under garage-data. Garage's own
# documentation warns that a filesystem copy taken while writes are in flight can be corrupt, and
# a live tar of the two volumes is also two copies taken at different instants: an index that
# names a block the data tar missed, or the reverse. So the service is **stopped** for the tar and
# started again, which makes both volumes one consistent point in time. The cost is a few seconds
# in which uploads and downloads fail and retry; a trap starts Garage again even if a tar fails.
# (garage.toml also takes Garage's own metadata snapshots every 6h, the recovery path its docs
# recommend for a corrupted metadata DB; they ride along inside garage-meta.)

# ## What this does NOT capture
#
# `.env`, which is a file on the host and not in any volume. It holds POSTGRES_PASSWORD,
# CADRE_API_SIGNING_KEY, the S3 credentials and Garage's two secrets, and a restore without it
# is a restore of data
# nothing can be pointed at. It is deliberately not copied into the backup - it would
# replicate every secret into whatever off-host store these get synced to - so its sha256
# goes into the manifest instead, and restore.sh checks it. Keep `.env` in a password
# manager or a secrets store, not here.
#
# And nothing at all about archive *decryption* keys, which the relay never holds. See
# "Backup and restore" in deploy/README.md before assuming a restore makes transcripts
# readable again.

set -euo pipefail

# Tars are streamed through stdout/stdin rather than written into a bind-mounted output
# directory, so the only `-v` below names a *volume*, never a host path. That is one less
# thing to get wrong when the daemon's idea of a path differs from the shell's - which on
# a Windows host it always does. `MSYS_NO_PATHCONV` is scoped to those calls for the same
# reason: Git Bash rewrites the `/data` in `-v vol:/data` into `C:/Program Files/Git/data`
# unless told not to, and setting it globally would mangle `--env-file` instead. Inert on
# Linux, where nothing reads it.
docker_run() { MSYS_NO_PATHCONV=1 docker run "$@"; }

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here"

BACKUP_DIR="${CADRE_BACKUP_DIR:-$here/backups}"
KEEP="${CADRE_BACKUP_KEEP:-14}"
ENV_FILE="${CADRE_ENV_FILE:-$here/.env}"
# Used only for `tar`, `gzip` and `sha256sum`. It is the Postgres image because that one
# is already pinned in docker-compose.yml and already present on any host running this
# stack; pinning a second image to get a tar would be a new dependency for nothing.
HELPER_IMAGE="${CADRE_BACKUP_HELPER_IMAGE:-postgres:17-alpine}"

# Word-split into an array because a shell has no way to pass a real list through the
# environment. `set -f` first so a `*` in the value is not expanded against the current
# directory - the split is still whitespace-only, so compose paths containing spaces are
# not supported, which is the price of the interface rather than an oversight.
set -f
# shellcheck disable=SC2206  # deliberate word splitting: this is a list of compose flags
COMPOSE_FILES=(${CADRE_COMPOSE_FILES:--f docker-compose.yml})
set +f

compose() {
  docker compose --env-file "$ENV_FILE" "${COMPOSE_FILES[@]}" "$@"
}

die() { echo "backup: $*" >&2; exit 1; }
log() { echo "backup: $*"; }

[ -f "$ENV_FILE" ] || die "no env file at $ENV_FILE (set CADRE_ENV_FILE)"

# The volume names are read back off the running containers rather than assembled from a
# guessed project prefix: `-p`, `COMPOSE_PROJECT_NAME` and a `name:` key in an override
# all change it, and a backup that silently tarred the wrong volume would look fine.
volume_of() {
  local service="$1" dest="$2" cid
  cid="$(compose ps -aq "$service" 2>/dev/null || true)"
  [ -n "$cid" ] || return 1
  docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$dest\"}}{{.Name}}{{end}}{{end}}" "$cid"
}

# Whether the project *has* this service at all, which is a different question from
# whether its volume could be resolved. Without the distinction, a stopped container or a
# failed `docker inspect` would be indistinguishable from "this deployment does not use
# archive storage" - and the difference between those two is a backup that silently
# contains no ciphertext.
has_service() {
  compose config --services 2>/dev/null | grep -qx "$1"
}

# env_setting KEY: KEY as compose will interpolate it, which is the shell's environment when
# set there and otherwise the env file's line. Parsed, not sourced, for the reason
# offsite-lib.sh gives: sourcing `.env` would execute whatever a value contains. The same
# reading as offsite_load_env: one pair of surrounding quotes is taken literally, and an
# unquoted value loses a trailing ` # comment`, trailing whitespace and a CRLF's `\r`. Like
# compose's dotenv, leading whitespace and an `export ` prefix are accepted: missing either
# would read `export S3_BUCKET=...` as unset, which is the silent case this exists for. Only
# *emptiness* matters to the caller. The remaining differences (no interpolation, a comment
# after a quoted value) all read a value as set, so they refuse, never skip.
env_setting() {
  local key="$1" line value found=""
  if [ -n "${!key+x}" ]; then printf '%s' "${!key}"; return; fi
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in export[[:space:]]*) line="${line#export}"; line="${line#"${line%%[![:space:]]*}"}";; esac
    case "$line" in "$key="*) ;; *) continue;; esac
    value="${line#*=}"
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}";;
      \'*\') value="${value#\'}"; value="${value%\'}";;
      *)
        value="${value%%[[:space:]]#*}"
        value="${value%"${value##*[![:space:]]}"}"
        ;;
    esac
    found="$value"
  done < "$ENV_FILE"
  printf '%s' "$found"
}

# The first S3_* variable that is set, or nothing. Any one of the three is "archive storage is
# configured" to the relay, which refuses a partial set rather than ignoring it, so any one of
# them means this deployment writes objects that a backup has to keep.
s3_configured_by() {
  local key
  for key in S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY S3_BUCKET; do
    if [ -n "$(env_setting "$key")" ]; then printf '%s' "$key"; return; fi
  done
}

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dest="$BACKUP_DIR/$stamp"
partial="$dest.partial"

[ -e "$dest" ] && die "$dest already exists"
rm -rf "$partial"
mkdir -p "$partial"

# ---------------------------------------------------------------------------
# 1. Postgres. First, for the ordering reason argued at the top.
# ---------------------------------------------------------------------------
# `-Fc` (custom format) rather than plain SQL: it is compressed, and pg_restore can select
# and reorder from it. pg_dump takes one MVCC snapshot for the whole run, so the dump is
# internally consistent no matter how long it takes or what the relay is doing meanwhile.
log "dumping postgres"
compose exec -T postgres pg_dump -U cadre -d cadre -Fc --no-owner --no-privileges \
  > "$partial/postgres.dump" \
  || die "pg_dump failed (is the stack running?)"
[ -s "$partial/postgres.dump" ] || die "pg_dump produced an empty file"

# ---------------------------------------------------------------------------
# 2. Garage, second: stopped, both volumes tarred, started again.
# ---------------------------------------------------------------------------
garage_meta_volume="$(volume_of garage /var/lib/garage/meta || true)"
garage_data_volume="$(volume_of garage /var/lib/garage/data || true)"
if [ -n "${garage_meta_volume:-}" ] && [ -n "${garage_data_volume:-}" ]; then
  # Started again on the way out whatever happens below, and only if this script stopped it:
  # a Garage an operator had stopped on purpose stays stopped. `restarting` counts as up - a
  # crash-looping Garage is between attempts, not stopped, and would write mid-tar - and a
  # query that fails is a refusal, not "stopped".
  garage_was_running="$(compose ps -q --status running --status restarting garage)" \
    || die "could not ask compose whether garage is running; refusing to tar its volumes blind"
  garage_restart_failed=""
  restart_garage() {
    if [ -n "${garage_was_running:-}" ]; then
      compose start garage >/dev/null 2>&1 || garage_restart_failed=1
    fi
  }
  trap restart_garage EXIT
  if [ -n "$garage_was_running" ]; then
    log "stopping garage for a consistent copy of its two volumes"
    compose stop garage >/dev/null || die "could not stop garage"
    # The assertion that matters: nothing of Garage's is left running to write under the tar.
    still_up="$(compose ps -q --status running --status restarting garage)" \
      || die "could not confirm garage stopped; refusing to tar its volumes"
    [ -z "$still_up" ] || die "garage is still up after 'compose stop garage'; refusing to tar its volumes while it can write"
  fi
  log "archiving garage volumes $garage_meta_volume and $garage_data_volume"
  docker_run --rm -v "$garage_meta_volume":/data:ro "$HELPER_IMAGE" \
    tar -czf - -C /data . > "$partial/garage-meta.tar.gz" \
    || die "garage metadata volume tar failed"
  docker_run --rm -v "$garage_data_volume":/data:ro "$HELPER_IMAGE" \
    tar -czf - -C /data . > "$partial/garage-data.tar.gz" \
    || die "garage data volume tar failed"
  restart_garage
  trap - EXIT
  if [ -n "$garage_restart_failed" ]; then
    # The backup below is still written - its tarballs are complete and consistent - but the
    # run exits non-zero at the end, so a scheduled backup that left storage down is noticed.
    echo "backup: WARNING: could not start garage again; archives and plugin downloads are down until: docker compose start garage" >&2
  elif [ -n "$garage_was_running" ]; then
    log "garage started again"
  fi
elif has_service garage; then
  # The service is in the compose file but its volumes could not be resolved: the container
  # was never created, or it binds a host path instead of a named volume, or `docker inspect`
  # failed. Refusing is the point - carrying on would produce a manifest that looks complete,
  # holds every key wrap, and holds no ciphertext at all, and nothing would notice until a
  # restore came back with unreadable archives.
  die "garage is a service in this project but its volumes could not be resolved; refusing to write a backup with no object store"
elif s3_var="$(s3_configured_by)" && [ -n "$s3_var" ]; then
  # No garage service, and S3 is configured anyway: the `s3` profile is off or an override
  # removed the service, while the relay is still set up to archive. The compose file refuses
  # the plain version of this state (S3 set, CADRE_S3 unset), so this is the one it cannot see:
  # CADRE_S3=false with S3 still set - an external store, whose backups are that store's
  # business - or a compose file of your own.
  die "$s3_var is set, so this deployment is configured to store archives, but this project has no garage service (is COMPOSE_PROFILES=s3 missing from $ENV_FILE?). Refusing to write a backup with no object store. Enable the s3 profile, or unset S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and S3_BUCKET if archives are really off. An external S3 store is backed up by its own provider, not by this script."
else
  # A supported deployment and the default: every S3_* unset, which both Go services read as
  # "no object store", so there are no objects to keep.
  log "no garage service in this project and no S3_* set - skipping object store (archives are off)"
fi

# ---------------------------------------------------------------------------
# 3. Caddy's data volume, if present.
# ---------------------------------------------------------------------------
# Not user data - it is the ACME account key and the issued certificates. Caddy re-issues
# from scratch without it, and Let's Encrypt allows 5 certificates per name per week, so a
# restore that loses this can lock a relay out of its own TLS for days. Cheap to keep.
caddy_volume="$(volume_of caddy /data || true)"
if [ -n "${caddy_volume:-}" ]; then
  log "archiving caddy volume $caddy_volume"
  docker_run --rm -v "$caddy_volume":/data:ro "$HELPER_IMAGE" \
    tar -czf - -C /data . > "$partial/caddy-data.tar.gz" \
    || die "caddy volume tar failed"
fi

# ---------------------------------------------------------------------------
# 4. Manifest, written last.
# ---------------------------------------------------------------------------
# Its presence is what marks the directory complete: everything above lands in `.partial`,
# and the rename at the end is the commit. A backup interrupted halfway can therefore
# never be mistaken for one that finished, which is the whole reason restore.sh is allowed
# to trust what it reads here.
#
# The `.env` digest is not paranoia. The commonest quiet restore failure is bringing the
# data back under credentials that no longer match it - a rotated S3_SECRET_ACCESS_KEY
# leaves Garage refusing the relay's signatures (and garage-init refusing, by name, to accept a
# key whose stored secret differs), a changed POSTGRES_PASSWORD leaves the relay unable to
# connect - and all look like "the restore did not work" rather than "the .env is wrong".
env_sha="$(sha256sum "$ENV_FILE" | cut -d' ' -f1)"
pg_version="$(compose exec -T postgres postgres --version | tr -d '\r')"

{
  printf '{\n'
  printf '  "createdAt": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '  "postgresVersion": "%s",\n' "$pg_version"
  # `objectStore` names what the tarballs are, so restore.sh can refuse a MinIO-era backup
  # (minio-data.tar.gz, no objectStore field) rather than pour it into the wrong volume.
  printf '  "objectStore": "%s",\n' "$( [ -n "${garage_meta_volume:-}" ] && echo garage )"
  printf '  "garageMetaVolume": "%s",\n' "${garage_meta_volume:-}"
  printf '  "garageDataVolume": "%s",\n' "${garage_data_volume:-}"
  printf '  "caddyVolume": "%s",\n' "${caddy_volume:-}"
  printf '  "envSha256": "%s",\n' "$env_sha"
  printf '  "files": {\n'
  first=1
  for f in postgres.dump garage-meta.tar.gz garage-data.tar.gz caddy-data.tar.gz; do
    [ -f "$partial/$f" ] || continue
    [ $first -eq 1 ] || printf ',\n'
    first=0
    printf '    "%s": { "bytes": %s, "sha256": "%s" }' \
      "$f" \
      "$(wc -c < "$partial/$f" | tr -d ' ')" \
      "$(sha256sum "$partial/$f" | cut -d' ' -f1)"
  done
  printf '\n  }\n}\n'
} > "$partial/manifest.json"

mv "$partial" "$dest"
log "wrote $dest"
ls -l "$dest"

# ---------------------------------------------------------------------------
# 5. Retention.
# ---------------------------------------------------------------------------
# Only *complete* backups are counted and only complete backups are pruned, so an
# interrupted run can neither be deleted as if it were a good copy nor push a good one out
# of the window. Pruning happens after the new backup has landed, so a failure above
# leaves the existing set untouched.
if [ "$KEEP" -gt 0 ]; then
  complete=()
  while IFS= read -r m; do
    complete+=("$(dirname "$m")")
  done < <(find "$BACKUP_DIR" -mindepth 2 -maxdepth 2 -name manifest.json 2>/dev/null | sort)
  count=${#complete[@]}
  if [ "$count" -gt "$KEEP" ]; then
    for old in "${complete[@]:0:$((count - KEEP))}"; do
      log "pruning $old"
      rm -rf "$old"
    done
  fi
fi

# Debris from runs that died partway. The most recent one is worth keeping to look at;
# a fortnight-old one is just disk. Unbounded `.partial` growth is otherwise the one way
# this script can fill a volume without ever reporting a problem.
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -name '*.partial' -mtime +7 -exec rm -rf {} + 2>/dev/null || true

# Last, so the backup above is kept: a Garage this run stopped and could not start again is an
# outage this run caused, and a scheduled job has to fail for anyone to hear about it.
[ -z "${garage_restart_failed:-}" ] || die "backup written to $dest, but garage could not be started again: run docker compose start garage"
