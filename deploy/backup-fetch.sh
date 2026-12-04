#!/usr/bin/env bash
#
# Fetches one off-host backup back to this host and unpacks it into a directory restore.sh
# accepts (#748). The second half of backup-offsite.sh, and what a restore drill on a *second*
# host uses.
#
#   deploy/backup-fetch.sh --list
#   deploy/backup-fetch.sh                 # newest
#   deploy/backup-fetch.sh 20260925T031500Z
#   deploy/backup-fetch.sh -o /srv/restore # where to unpack, default $CADRE_BACKUP_DIR/fetched
#
# Prints the path it wrote on stdout and nothing else, so a caller can do:
#
#   dir="$(deploy/backup-fetch.sh)" && deploy/restore.sh --yes "$dir"
#
# Configuration is backup-offsite.sh's, from the same `.env` or the environment; see the header
# there. CADRE_OFFSITE_PASSPHRASE_FILE is required whenever the stored objects are `.tar.enc`.

set -euo pipefail

export CADRE_OFFSITE_CALLER_PWD="$PWD"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here"

ENV_FILE="${CADRE_ENV_FILE:-$here/.env}"
BACKUP_DIR="${CADRE_BACKUP_DIR:-$here/backups}"
AWS_IMAGE="${CADRE_OFFSITE_AWS_IMAGE:-amazon/aws-cli:2.37.2}"

die() { echo "backup-fetch: $*" >&2; exit 1; }
log() { echo "backup-fetch: $*" >&2; }

# shellcheck source=deploy/offsite-lib.sh
. "$here/offsite-lib.sh"
offsite_load_env "$ENV_FILE"

target="${CADRE_OFFSITE_TARGET:-}"
[ -n "$target" ] || die "CADRE_OFFSITE_TARGET is not set; see the header of backup-offsite.sh"
stamp="${CADRE_OFFSITE_STAMP:-}"
# Not $CADRE_BACKUP_DIR itself: on the host that made the backup, the newest stamp is already
# there as the local copy, and unpacking over it would be refused (or, worse, not be).
out="$BACKUP_DIR/fetched"
while [ $# -gt 0 ]; do
  case "$1" in
    --list) stamp="" ; list=1; shift;;
    -o) out="$(offsite_abspath "${2:?}")"; shift 2;;
    -*) die "unknown option $1";;
    *) stamp="$1"; shift;;
  esac
done

# "<bytes> <name>" per stored backup. Only names backup-offsite.sh writes are listed, so a
# half-sent `.incoming-*` object or an `.rsync-partial` directory can never be "the newest".
remote_list() {
  local bucket_path bucket prefix dest
  {
    case "$target" in
      s3://*)
        bucket_path="${target#s3://}"
        bucket="${bucket_path%%/*}"
        prefix="${bucket_path#"$bucket"}"
        prefix="${prefix#/}"
        if [ -n "$prefix" ]; then prefix="${prefix%/}/"; fi
        # High-level `s3 ls` returns an error code for an empty prefix.
        offsite_aws s3api list-objects-v2 --bucket "$bucket" --prefix "$prefix" --delimiter / \
          --query 'Contents[].[Size, Key]' --output text < /dev/null |
          awk -F '\t' '{sub(/.*\//, "", $2); print $1, $2}'
        ;;
      rsync:*)
        dest="${target#rsync:}"
        case "$dest" in
          *:*) ssh "${dest%%:*}" ls -l "${dest#*:}" < /dev/null | awk '{print $5, $9}' ;;
          *) ls -l "$dest" | awk '{print $5, $9}' ;;
        esac
        ;;
      *) die "CADRE_OFFSITE_TARGET must start with s3:// or rsync:" ;;
    esac
  } | awk '/^[0-9]+ [0-9]{8}T[0-9]{6}Z[.]tar([.]enc)?$/'
}

if [ "${list:-0}" = 1 ] || [ -z "$stamp" ]; then
  listing="$(remote_list)" || die "could not list offsite backups"
  if [ "${list:-0}" = 1 ]; then
    [ -z "$listing" ] || printf '%s\n' "$listing"
    exit 0
  fi
  stamp="$(printf '%s\n' "$listing" | awk '{print $2}' | sort | tail -1 | sed -E 's/\.tar(\.enc)?$//')"
  [ -n "$stamp" ] || die "$target holds no backups"
fi
case "$stamp" in *[!0-9A-Za-z]*) die "refusing a stamp with anything but letters and digits";; esac

# Which suffix is stored, if the caller did not say: check for the encrypted one first.
name=""
case "$target" in
  s3://*)
    prefix="${target%/}"
    for candidate in "$stamp.tar.enc" "$stamp.tar"; do
      if [ -n "$(offsite_aws s3 ls "$prefix/$candidate" | awk -v n="$candidate" '$4 == n')" ]; then name="$candidate"; break; fi
    done
    ;;
  rsync:*)
    dest="${target#rsync:}"
    for candidate in "$stamp.tar.enc" "$stamp.tar"; do
      case "$dest" in
        *:*) if ssh "${dest%%:*}" test -f "${dest#*:}/$candidate"; then name="$candidate"; break; fi ;;
        *)   if [ -f "$dest/$candidate" ]; then name="$candidate"; break; fi ;;
      esac
    done
    ;;
esac
[ -n "$name" ] || die "$target has no $stamp.tar or $stamp.tar.enc"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
log "fetching $name"
case "$target" in
  s3://*) offsite_aws s3 cp "${target%/}/$name" - < /dev/null > "$work/$name" ;;
  rsync:*)
    dest="${target#rsync:}"
    case "$dest" in
      *:*) command -v rsync >/dev/null || die "rsync is not installed on this host"
           rsync -t "${dest%%:*}:${dest#*:}/$name" "$work/$name" ;;
      *)   cp "$dest/$name" "$work/$name" ;;
    esac
    ;;
esac
[ -s "$work/$name" ] || die "$name came back empty"

case "$name" in
  *.enc)
    passphrase_file="$(offsite_abspath "${CADRE_OFFSITE_PASSPHRASE_FILE:-}")"
    [ -n "$passphrase_file" ] || die "the stored backup is encrypted; set CADRE_OFFSITE_PASSPHRASE_FILE"
    [ -r "$passphrase_file" ] || die "CADRE_OFFSITE_PASSPHRASE_FILE=$passphrase_file is not readable"
    openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$passphrase_file" \
      -in "$work/$name" -out "$work/$stamp.tar" || die "decryption failed (wrong passphrase?)"
    name="$stamp.tar"
    ;;
esac

mkdir -p "$out"
[ -e "$out/$stamp" ] && die "$out/$stamp already exists; move it or pass -o"
tar -C "$out" -xf "$work/$name"
[ -f "$out/$stamp/manifest.json" ] || die "the archive has no manifest.json; refusing to call it a backup"

# restore.sh verifies the manifest's own checksums, so nothing is unpacked into place until
# that passes - a corrupt object fails there rather than at pg_restore.
log "unpacked to $out/$stamp"
printf '%s\n' "$out/$stamp"
