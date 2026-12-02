#!/usr/bin/env bash
#
# Restores a backup made by deploy/backup.sh into this compose project (issue #6).
#
#   deploy/restore.sh deploy/backups/20260814T101500Z
#   deploy/restore.sh --yes /srv/cadre-backups/20260814T101500Z
#
# **This destroys the current contents of the Postgres database and Garage's two volumes.**
# It is the recovery path, not a merge: the database is dropped and recreated, and the
# object store is emptied before the tarball is unpacked. Anything written since the
# backup is gone. The prompt is the only guard; `--yes` removes it for scripted drills.
#
# ## Order of operations, and why verification comes first
#
# Every artifact is checksummed against the manifest *before* anything is stopped or
# dropped. A restore that discovers a truncated dump after it has already dropped the
# database has converted a recoverable outage into an unrecoverable one, and that is
# exactly the moment nobody is in a state to improvise.
#
# Then: stop the writers (`cadre-relay`, `cadre-api`, caddy), restore Postgres, restore
# Garage, start everything. Nothing is writing while the two stores are replaced, so the
# snapshot-skew argument in backup.sh does not apply in this direction.
#
# The writers are named below, but every name is **checked against `docker compose config
# --services`** before the prompt, because an unchecked name is what broke this script: it
# stopped a service called `relay` long after the Go port renamed it `cadre-relay`,
# swallowed the "no such service" error, asked `compose ps -q relay` whether anything was
# still up (nothing matched the name, so nothing was), and restored Postgres underneath a
# running relay (#744). See "Which services write to Postgres" below.
#
# ## Two things a restored stack still needs from you
#
# - **The matching `.env`.** The manifest records its sha256 and a mismatch is reported
#   below, because a rotated S3 credential or Postgres password produces a stack that
#   comes up and then cannot reach its own data - which reads as "the restore failed".
# - **A backup this version knows.** Every data file a backup carries has to be one this
#   script restores; a tarball it does not know (another object store's volume, a newer or
#   older stack's layout) is refused before anything is touched, because restoring the rest
#   would replace the database under objects that are not there.
# - **A service image no older than the dump.** `cadre-api` owns the schema and applies
#   its embedded goose migrations on boot, so restoring an older database under a newer
#   image migrates forward on its own. The reverse does not work: a dump from a schema the
#   image has never heard of leaves rows the code cannot read. Restore under the image you
#   backed up from or a later one.

set -euo pipefail

docker_run() { MSYS_NO_PATHCONV=1 docker run "$@"; }  # see backup.sh

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ASSUME_YES=0
if [ "${1:-}" = "--yes" ] || [ "${1:-}" = "-y" ]; then
  ASSUME_YES=1
  shift
fi

src="${1:-}"
[ -n "$src" ] || { echo "usage: restore.sh [--yes] <backup-dir>" >&2; exit 2; }
src="$(cd "$src" && pwd)" || exit 2

cd "$here"

ENV_FILE="${CADRE_ENV_FILE:-$here/.env}"
HELPER_IMAGE="${CADRE_BACKUP_HELPER_IMAGE:-postgres:17-alpine}"
set -f  # see backup.sh: keeps a `*` in the value from globbing during the split below
# shellcheck disable=SC2206  # deliberate word splitting: this is a list of compose flags
COMPOSE_FILES=(${CADRE_COMPOSE_FILES:--f docker-compose.yml})
set +f

compose() {
  docker compose --env-file "$ENV_FILE" "${COMPOSE_FILES[@]}" "$@"
}

die() { echo "restore: $*" >&2; exit 1; }
log() { echo "restore: $*"; }

[ -f "$ENV_FILE" ] || die "no env file at $ENV_FILE (set CADRE_ENV_FILE)"
manifest="$src/manifest.json"
# The manifest is written last by backup.sh and the directory is renamed into place after
# it, so its absence means the backup never finished - refusing here is the point of that
# design rather than an incidental check.
[ -f "$manifest" ] || die "$src has no manifest.json; it is not a completed backup"

recorded_sha() {
  sed -n "s/.*\"$1\": { \"bytes\": [0-9]*, \"sha256\": \"\([0-9a-f]*\)\".*/\1/p" "$manifest"
}

# ---------------------------------------------------------------------------
# 0. Verify, before touching anything.
# ---------------------------------------------------------------------------
# Every data file, known or refused, first: a backup whose object tarball this script does not
# restore would otherwise have its database restored and its objects silently left behind, so
# archived transcripts and plugin downloads would point at nothing. Both sides are checked -
# the manifest's entries and the files on disk - so a tarball lost in transit is refused for
# what it is rather than as a missing file. Only data files count (`*.tar.gz`, `*.dump`): a
# note or a stray file beside the backup is not something anything would try to restore.
# Exact names, not a space-separated list, so a file called `postgres.dump caddy-data.tar.gz`
# cannot pass as known; whitespace in the manifest is tolerated, so a hand-edited or reindented
# manifest cannot hide an entry; symlinks count as files, as the per-file checks below read them.
unknown=""
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$f" in
    postgres.dump | garage-meta.tar.gz | garage-data.tar.gz | caddy-data.tar.gz) ;;
    *) case "$unknown" in *"'$f'"*) ;; *) unknown="$unknown '$f'" ;; esac ;;
  esac
done < <(
  sed -n 's/^[[:space:]]*"\([^"]*\)"[[:space:]]*:[[:space:]]*{[[:space:]]*"bytes".*/\1/p' "$manifest"
  find "$src" -maxdepth 1 \( -type f -o -type l \) \( -name '*.tar.gz' -o -name '*.dump' \) -exec basename {} \;
)
if [ -n "$unknown" ]; then
  die "$src carries$unknown, which this restore.sh does not restore: it is a backup from a different object store or a different version of this stack. Nothing has been touched. Restore it with the version of deploy/ that wrote it, or remove those files and their manifest entries to restore the rest - anything they held is then gone."
fi

have_garage_meta=0
have_garage_data=0
have_caddy_tar=0
for f in postgres.dump garage-meta.tar.gz garage-data.tar.gz caddy-data.tar.gz; do
  want="$(recorded_sha "$f")"
  if [ -z "$want" ]; then
    [ -f "$src/$f" ] && die "$f is present but absent from the manifest"
    continue
  fi
  [ -f "$src/$f" ] || die "manifest lists $f but the file is missing"
  got="$(sha256sum "$src/$f" | cut -d' ' -f1)"
  [ "$got" = "$want" ] || die "$f checksum mismatch (manifest $want, file $got)"
  log "verified $f"
  # if/fi rather than `[ ... ] && flag=1`: under `set -e` the latter is a whole statement
  # whose status is the failed test's, which is exactly the shape that turns "this file is
  # not the caddy tarball" into a silent early exit if the loop is ever moved into a
  # function.
  if [ "$f" = "garage-meta.tar.gz" ]; then have_garage_meta=1; fi
  if [ "$f" = "garage-data.tar.gz" ]; then have_garage_data=1; fi
  if [ "$f" = "caddy-data.tar.gz" ]; then have_caddy_tar=1; fi
done
# The two halves of one store: the index without the blocks is objects that 404, the blocks
# without the index are bytes nothing can name. backup.sh always writes both.
if [ "$have_garage_meta" -ne "$have_garage_data" ]; then
  die "the backup has only one of garage-meta.tar.gz and garage-data.tar.gz; they are one object store and are restored together or not at all"
fi
have_garage=$have_garage_meta

# A checksum proves the file arrived intact. It does not prove it is *restorable*, and the
# difference matters because everything after the prompt is destructive: `pg_restore -l`
# reads the custom-format archive's table of contents and `tar -tz` walks the whole
# tarball, so a dump this Postgres cannot read, or a tarball truncated before its manifest
# was written, is caught while the current data is still there. Both run in a throwaway
# helper container rather than through compose, so they work on a host where nothing is up
# yet - which is the situation a real restore starts from.
log "reading the dump's table of contents"
docker_run --rm -i "$HELPER_IMAGE" pg_restore --list < "$src/postgres.dump" >/dev/null \
  || die "postgres.dump is not a pg_dump custom-format archive this Postgres can read"

if [ "$have_garage" -eq 1 ]; then
  for f in garage-meta.tar.gz garage-data.tar.gz; do
    log "walking $f"
    docker_run --rm -i "$HELPER_IMAGE" tar -tzf - < "$src/$f" >/dev/null \
      || die "$f is not a readable gzip tarball"
  done
fi

want_env="$(sed -n 's/.*"envSha256": "\([0-9a-f]*\)".*/\1/p' "$manifest")"
got_env="$(sha256sum "$ENV_FILE" | cut -d' ' -f1)"
if [ -n "$want_env" ] && [ "$want_env" != "$got_env" ]; then
  echo "restore: WARNING - $ENV_FILE differs from the one this backup was taken with." >&2
  echo "restore:   If POSTGRES_PASSWORD, S3_ACCESS_KEY_ID or S3_SECRET_ACCESS_KEY changed," >&2
  echo "restore:   (garage-init names a key whose stored secret differs; the rest do not)" >&2
  echo "restore:   the stack will come up and then fail to reach its own data." >&2
fi

# Which services write to Postgres. Checked here, with the artifacts and before the prompt,
# so a stack this script does not recognise is refused while nothing has been touched.
#
# Both Go services write: `cadre-relay` (archives, shares, the machine plane) and `cadre-api`
# (users, devices, workspaces, machines - and it owns the schema). The list is written out
# rather than inferred from, say, which services carry a DATABASE_URL, because inferring it
# means parsing compose's rendered YAML in shell, and a parser that is wrong is a silent
# version of the defect this replaces. What makes the written-out list safe is the check
# below: `docker compose config --services` renders exactly the project this invocation will
# act on - every override in CADRE_COMPOSE_FILES applied, every inactive profile removed - and
# a writer that is not in it aborts the restore. That covers a rename in docker-compose.yml,
# a CADRE_COMPOSE_FILES that points at the wrong stack, and a writer moved behind a profile
# (which cannot be told apart from the other two, and is not a configuration this deployment
# has, so it is refused with them). `deploy/restore.test.sh` reads the real compose file and
# goes red if these two names ever leave it.
services="$(compose config --services)" \
  || die "could not read the service list with 'docker compose config --services'; refusing to restore blind"

postgres_writers="cadre-relay cadre-api"
if printf '%s\n' "$services" | grep -qx cadre-registry; then
  postgres_writers="$postgres_writers cadre-registry"
fi

for writer in $postgres_writers; do
  printf '%s\n' "$services" | grep -qx "$writer" \
    || die "'$writer' is not a service in this compose project ('docker compose config --services' lists: $(printf '%s' "$services" | tr '\n' ' ')). It writes to Postgres, so restoring without stopping it is exactly what this check exists to prevent. If it was renamed, update postgres_writers in restore.sh; otherwise check CADRE_COMPOSE_FILES."
done

# A backup that holds objects needs a project that can take them back. Garage sits behind the
# `s3` profile, so a backup taken on an archiving stack and restored onto a stack with the
# profile off would otherwise die later, on compose's bare "no such service" from
# `up -d garage`. Checked here, with the writers, so it fails before the prompt and before
# anything is dropped.
if [ "$have_garage" -eq 1 ] && ! printf '%s\n' "$services" | grep -qx garage; then
  die "the backup has objects (garage-meta.tar.gz, garage-data.tar.gz) but this compose project has no garage service. The object store is opt-in: set COMPOSE_PROFILES=s3 and CADRE_S3=true (with GARAGE_RPC_SECRET and GARAGE_ADMIN_TOKEN) in $ENV_FILE to restore them, or remove both garage tarballs from the backup (and their manifest entries) to restore the database alone."
fi

if [ "$ASSUME_YES" -ne 1 ]; then
  echo
  echo "About to DESTROY the current database and object store of this compose project"
  echo "and replace them with $src."
  printf "Type 'restore' to continue: "
  read -r answer
  [ "$answer" = "restore" ] || die "aborted"
fi

# ---------------------------------------------------------------------------
# 1. Stop the writers.
# ---------------------------------------------------------------------------
# `stop`, not `down`: the volumes and the network stay, and a `--remove-orphans` surprise
# cannot take an unrelated container with it. caddy goes too so a service is not restarted
# by a health-driven request while the database is missing.
#
# **Two services write to Postgres and both have to go**: `cadre-relay` (archives, shares)
# and `cadre-api` (users, devices, workspaces, machines; it also owns the schema). Stopping
# one and not the other is the same defect as stopping neither. If either is still connected
# when the database is dropped it will reconnect and write into the restored one, quietly
# mixing post-backup rows into what is supposed to be a point-in-time recovery.
#
# Which ones they are was settled before the prompt, against the compose file (see
# "Which services write to Postgres" above), so a name here cannot be one that does not exist.
# caddy is stopped with its own errors swallowed because it is legitimately absent in
# projects that put it behind a profile - but only after checking that is *why* it failed.
log "stopping $postgres_writers and caddy"
stop_failed=""
for svc in caddy $postgres_writers; do
  if ! err="$(compose stop "$svc" 2>&1)"; then
    if printf '%s\n' "$services" | grep -qx "$svc"; then
      # It is a service here, so the failure is a real one: refusing beats restoring under
      # a writer and calling the result a point-in-time recovery.
      die "compose stop $svc failed: $err"
    fi
    stop_failed="$stop_failed $svc"
  fi
done
[ -z "$stop_failed" ] || log "not services in this project, skipped:$stop_failed"

# Garage too, when its volumes are about to be replaced - here, before the database is dropped,
# so a Garage that will not stop is refused while nothing has been touched. Refused rather than
# swallowed: replacing a SQLite database and its blocks under a Garage that is still up is the
# corruption the swap below is written to avoid.
if [ "$have_garage" -eq 1 ]; then
  compose stop garage >/dev/null || die "compose stop garage failed; refusing to restore under a running Garage"
  garage_up="$(compose ps --status running --status restarting -q garage)" \
    || die "could not query whether garage is running; refusing to restore blind"
  [ -z "$garage_up" ] || die "garage is still up after 'compose stop garage'; it would write into the volumes this restore replaces, so stop it (or fix why it cannot stop) before restoring"
fi

# The assertion, and the one that matters. `--status` and not a bare `ps -q`: every value
# passed to `--status` implies `--all`, so this filters the project's containers by state
# instead of depending on the plain command's default (compose v2 shows running containers
# only; v1 showed every one), which is the kind of version-dependent default a restore
# guard should not rest on.
#
# `restarting` is in the list because a crash-looping writer is not `running` between its
# attempts: it is the one state that looks stopped while the process is still there, and a
# relay that reconnects after the drop is exactly what this is guarding against.
# shellcheck disable=SC2086  # a list of service names, split on purpose
still_up="$(compose ps --status running --status restarting -q $postgres_writers)" \
  || die "could not query whether the writers are running; refusing to restore blind"
if [ -n "$still_up" ]; then
  # shellcheck disable=SC2086
  die "postgres writers are still up after 'compose stop $postgres_writers':$(compose ps --status running --status restarting --format ' {{.Service}}' $postgres_writers 2>/dev/null || true). They write to the database this restore is about to drop, so stop them (or fix why they cannot stop) before restoring."
fi

# ---------------------------------------------------------------------------
# 2. Postgres.
# ---------------------------------------------------------------------------
log "starting postgres"
compose up -d postgres
for _ in $(seq 1 60); do
  if compose exec -T postgres pg_isready -h 127.0.0.1 -U cadre -d cadre >/dev/null 2>&1; then break; fi
  sleep 2
done
compose exec -T postgres pg_isready -h 127.0.0.1 -U cadre -d cadre >/dev/null \
  || die "postgres did not become ready"

# The manifest has carried `postgresVersion` since the backup; this is where it earns its
# place. A warning rather than a refusal, because restoring into a *newer* Postgres is
# routine and only the other direction fails - and it fails after the drop, which is
# precisely why it is worth saying before it.
want_pg="$(sed -n 's/.*"postgresVersion": "\([^"]*\)".*/\1/p' "$manifest")"
got_pg="$(compose exec -T postgres postgres --version | tr -d '\r')"
if [ -n "$want_pg" ] && [ "$want_pg" != "$got_pg" ]; then
  echo "restore: WARNING - dumped from '$want_pg', restoring into '$got_pg'." >&2
  echo "restore:   A dump from a newer Postgres cannot be read by an older one." >&2
fi

# The Garage targets are resolved *before* the drop for the same reason the artifacts were
# checked before it: finding out that this project has no garage container once the old
# database is gone leaves restored rows beside whatever objects happened to be there, and
# nothing to go back to. `create`, not `up`: the container (and so its volumes) must exist,
# but a Garage started now would only have to be stopped again for the swap.
garage_meta_volume=""
garage_data_volume=""
if [ "$have_garage" -eq 1 ]; then
  log "resolving the garage volumes"
  compose create garage >/dev/null
  cid="$(compose ps -aq garage)"
  [ -n "$cid" ] || die "no garage container in this project, but the backup has objects"
  garage_meta_volume="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/garage/meta"}}{{.Name}}{{end}}{{end}}' "$cid")"
  garage_data_volume="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/garage/data"}}{{.Name}}{{end}}{{end}}' "$cid")"
  [ -n "$garage_meta_volume" ] && [ -n "$garage_data_volume" ] \
    || die "garage container does not mount named volumes at /var/lib/garage/meta and /var/lib/garage/data"
fi

# DROP/CREATE rather than `pg_restore --clean`: --clean drops objects the dump knows
# about, which leaves behind anything created since (a table from a migration that has
# been rolled back, a manual index) and quietly restores into a schema that is not the one
# backed up. WITH (FORCE) terminates leftover sessions - PG13+, and the compose file pins
# 17 - so a forgotten psql does not stall the recovery.
log "recreating the database"
compose exec -T postgres psql -U cadre -d postgres -v ON_ERROR_STOP=1 \
  -c 'DROP DATABASE IF EXISTS cadre WITH (FORCE);' \
  -c 'CREATE DATABASE cadre OWNER cadre;' >/dev/null

log "restoring postgres dump"
compose exec -T postgres pg_restore -U cadre -d cadre --no-owner --no-privileges --exit-on-error \
  < "$src/postgres.dump" \
  || die "pg_restore failed"

# ---------------------------------------------------------------------------
# 3. Garage: both volumes, with the service stopped.
# ---------------------------------------------------------------------------
# Garage was stopped in step 1, with the writers, and asserted stopped there. Not started again
# here - step 5's `up -d` starts it, and garage-init with it, which finds the restored layout,
# key and buckets and changes nothing.
if [ "$have_garage" -eq 1 ]; then
  log "replacing $garage_meta_volume"
  docker_run --rm -i -v "$garage_meta_volume":/data "$HELPER_IMAGE" \
    sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -xzf - -C /data' \
    < "$src/garage-meta.tar.gz" \
    || die "garage metadata volume restore failed"
  log "replacing $garage_data_volume"
  docker_run --rm -i -v "$garage_data_volume":/data "$HELPER_IMAGE" \
    sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -xzf - -C /data' \
    < "$src/garage-data.tar.gz" \
    || die "garage data volume restore failed"
fi

# ---------------------------------------------------------------------------
# 4. Caddy's certificates, when the backup carries them.
# ---------------------------------------------------------------------------
#
# Not fatal when it cannot be placed - the target project may legitimately keep caddy
# behind a profile - but not silent either. Skipping this without a word would let the
# script report "done" while leaving the deployment to re-issue certificates, against a
# limit of 5 per name per week, which is the exact outcome backing the volume up was for.
if [ "$have_caddy_tar" -eq 1 ]; then
  caddy_volume=""
  compose up -d caddy >/dev/null 2>&1 || true
  cid="$(compose ps -aq caddy 2>/dev/null || true)"
  if [ -n "$cid" ]; then
    caddy_volume="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$cid")"
  fi
  if [ -n "$caddy_volume" ]; then
    log "restoring caddy certificates into $caddy_volume"
    compose stop caddy >/dev/null
    docker_run --rm -i -v "$caddy_volume":/data "$HELPER_IMAGE" \
      sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -xzf - -C /data' \
      < "$src/caddy-data.tar.gz" \
      || die "caddy volume restore failed"
  else
    echo "restore: WARNING - the backup carries caddy-data.tar.gz but this project has no" >&2
    echo "restore:   caddy container with a /data volume, so the ACME account and" >&2
    echo "restore:   certificates were NOT restored. Expect re-issuance on the next boot." >&2
  fi
fi

# ---------------------------------------------------------------------------
# 5. Back up.
# ---------------------------------------------------------------------------
log "starting the stack"
compose up -d
log "done - restored from $src"
echo
echo "restore: Redis was not restored and has no volume: presence, socket.io room state and"
echo "restore: rate-limit counters start empty by design. Users show offline until they reconnect."
