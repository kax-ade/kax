#!/usr/bin/env bash
#
# Takes a backup with backup.sh and ships it off this host (#748). Meant to be run on a
# schedule - deploy/systemd/ has a timer, and deploy/README.md a cron line - and safe to run
# by hand.
#
#   deploy/backup-offsite.sh                 # backup.sh, then upload the new backup
#   deploy/backup-offsite.sh --upload-only DIR   # upload an existing backup directory
#
# A backup on the same disk as the database survives a bad migration and nothing else: not a
# lost volume, not a lost host, not an operator's `down -v`. So this is what makes backup.sh a
# backup.
#
# ## Configuration
#
# Read from the environment, and otherwise from the same `.env` backup.sh uses - only the
# `CADRE_OFFSITE_*` lines, parsed rather than sourced, so nothing else in that file is
# executed or exported:
#
#   CADRE_OFFSITE_TARGET      where to send it. Required. One of:
#                               s3://bucket/prefix        any S3-compatible store
#                               rsync:user@host:/path     rsync over ssh
#                               rsync:/mnt/backup/cadre   rsync to a mounted path
#   CADRE_OFFSITE_S3_ENDPOINT   S3 endpoint URL, for anything that is not AWS
#                               (e.g. https://<account>.r2.cloudflarestorage.com)
#   CADRE_OFFSITE_S3_REGION     default us-east-1
#   CADRE_OFFSITE_S3_ACCESS_KEY_ID / CADRE_OFFSITE_S3_SECRET_ACCESS_KEY
#                               the *off-host* store's credentials. Deliberately not the
#                               stack's S3_* pair: the backup of an object store must not be
#                               deletable with that object store's own key.
#   CADRE_OFFSITE_KEEP          remote backups to keep (s3 only); default 30, 0 keeps all
#   CADRE_OFFSITE_PASSPHRASE_FILE
#                               a file holding a passphrase. When set, the upload is
#                               encrypted with it (openssl, AES-256-CBC, PBKDF2) before it
#                               leaves the host. Strongly recommended: the dump holds every
#                               account's email and password hash.
#   CADRE_OFFSITE_DOCKER_NETWORK
#                               a docker network for the upload container; only the drill
#                               needs it, to reach its own MinIO.
#
# ## What leaves the host
#
# One file per backup, `<stamp>.tar` (or `<stamp>.tar.enc`): the backup directory backup.sh
# wrote, manifest and checksums included, so what arrives is verified by restore.sh exactly
# as a local backup is. One file rather than a mirrored directory, because an object store
# has no rename: a directory uploaded file by file can be seen half-written, and a single
# object is either there or not.
#
# `.env` never leaves, for the reason backup.sh gives; its digest is in the manifest.
#
# Getting it back is deploy/backup-fetch.sh, which prints a directory restore.sh accepts.

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here"

ENV_FILE="${CADRE_ENV_FILE:-$here/.env}"
BACKUP_DIR="${CADRE_BACKUP_DIR:-$here/backups}"
# Pinned for the reason docker-compose.yml pins minio: an image that changes underneath a
# scheduled job is the job that fails at 3am. Bump deliberately.
AWS_IMAGE="${CADRE_OFFSITE_AWS_IMAGE:-amazon/aws-cli:2.37.2}"

die() { echo "backup-offsite: $*" >&2; exit 1; }
log() { echo "backup-offsite: $*"; }

# shellcheck source=deploy/offsite-lib.sh
. "$here/offsite-lib.sh"
offsite_load_env "$ENV_FILE"

target="${CADRE_OFFSITE_TARGET:-}"
[ -n "$target" ] || die "CADRE_OFFSITE_TARGET is not set (s3://bucket/prefix or rsync:host:/path); see the header of this script"
keep="${CADRE_OFFSITE_KEEP:-30}"
case "$keep" in ''|*[!0-9]*) die "CADRE_OFFSITE_KEEP=$keep is not a whole number";; esac

passphrase_file="${CADRE_OFFSITE_PASSPHRASE_FILE:-}"
if [ -n "$passphrase_file" ]; then
  [ -r "$passphrase_file" ] || die "CADRE_OFFSITE_PASSPHRASE_FILE=$passphrase_file is not readable"
  [ "$(wc -c < "$passphrase_file" | tr -d ' ')" -ge 16 ] || die "the passphrase in $passphrase_file is under 16 bytes"
  command -v openssl >/dev/null || die "openssl is needed to encrypt the upload"
fi

case "$target" in
  s3://*|rsync:*) ;;
  *) die "CADRE_OFFSITE_TARGET must start with s3:// or rsync:";;
esac

# ---------------------------------------------------------------------------
# 1. The backup.
# ---------------------------------------------------------------------------
if [ "${1:-}" = "--upload-only" ]; then
  src="${2:-}"
  [ -n "$src" ] || die "--upload-only needs a backup directory"
else
  CADRE_ENV_FILE="$ENV_FILE" CADRE_BACKUP_DIR="$BACKUP_DIR" "$here/backup.sh"
  manifest="$(find "$BACKUP_DIR" -mindepth 2 -maxdepth 2 -name manifest.json | sort | tail -1)"
  [ -n "$manifest" ] || die "backup.sh finished but no completed backup is in $BACKUP_DIR"
  src="$(dirname "$manifest")"
fi
[ -f "$src/manifest.json" ] || die "$src has no manifest.json; it is not a completed backup"
stamp="$(basename "$src")"

# ---------------------------------------------------------------------------
# 2. One file, encrypted if configured, beside the backup directory.
# ---------------------------------------------------------------------------
# Built on disk rather than streamed straight into the upload: rsync needs a file, and a
# retry of a failed upload should not have to re-read the database.
work="$(mktemp -d "$BACKUP_DIR/.offsite.XXXXXX")"
trap 'rm -rf "$work"' EXIT
name="$stamp.tar"
tar -C "$(dirname "$src")" -cf "$work/$name" "$stamp"
if [ -n "$passphrase_file" ]; then
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
    -pass "file:$passphrase_file" -in "$work/$name" -out "$work/$name.enc"
  rm -f "$work/$name"
  name="$name.enc"
fi
bytes="$(wc -c < "$work/$name" | tr -d ' ')"
log "uploading $name ($bytes bytes) to $target"

# ---------------------------------------------------------------------------
# 3. Upload, then prune.
# ---------------------------------------------------------------------------
case "$target" in
  s3://*)
    prefix="${target%/}"
    # Written under a temporary name and copied into place: an interrupted multipart upload
    # never becomes visible, but a *completed* upload of a truncated stream would, and the
    # copy only happens once the first command has exited 0.
    # --expected-size: from a stream the CLI cannot see the length, and without it an upload
    # past ~50 GB picks a part size too small for S3's 10,000-part limit.
    offsite_aws s3 cp - "$prefix/.incoming-$name" --only-show-errors \
      --expected-size "$bytes" < "$work/$name"
    offsite_aws s3 mv "$prefix/.incoming-$name" "$prefix/$name" --only-show-errors
    # Size check against what was sent, so a store that accepted fewer bytes is caught here
    # rather than at restore time.
    remote_bytes="$(offsite_aws s3 ls "$prefix/$name" | awk -v n="$name" '$4 == n {print $3}')"
    [ "$remote_bytes" = "$bytes" ] || die "uploaded $bytes bytes but $prefix/$name reports ${remote_bytes:-nothing}"
    if [ "$keep" -gt 0 ]; then
      # Only names this script writes are candidates, sorted by the stamp in the name - which
      # is UTC and sorts lexically - rather than by the store's modification time.
      mapfile -t remote < <(offsite_aws s3 ls "$prefix/" \
        | awk '{print $4}' | grep -E '^[0-9]{8}T[0-9]{6}Z\.tar(\.enc)?$' | sort)
      if [ "${#remote[@]}" -gt "$keep" ]; then
        for old in "${remote[@]:0:$((${#remote[@]} - keep))}"; do
          log "pruning $prefix/$old"
          offsite_aws s3 rm "$prefix/$old" --only-show-errors
        done
      fi
    fi
    ;;
  rsync:*)
    dest="${target#rsync:}"
    command -v rsync >/dev/null || die "rsync is not installed on this host"
    # --partial-dir keeps a half-sent file out of the destination's own listing; the final
    # name appears only when the transfer completes. No remote pruning: rsync cannot see the
    # remote side's age reliably, so retention there is the remote host's job (a
    # `find -mtime +30 -delete` on it, or its own snapshotting).
    rsync -t --partial-dir=.rsync-partial "$work/$name" "${dest%/}/$name"
    ;;
esac

log "shipped $stamp to $target"
