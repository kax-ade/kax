#!/usr/bin/env bash
#
# Shell-level test for backup-offsite.sh and backup-fetch.sh (#748). Runs **without Docker**,
# over the rsync-to-a-path target, so it is the same test on a laptop and on a runner:
#
#   deploy/offsite.test.sh
#
# The S3 half needs a daemon and a store, and is exercised by deploy-drill.yml against a
# drill-only S3 endpoint (`offsite-s3` in docker-compose.drill.yml). What this pins is everything the two targets share: which backup is
# shipped, that the round trip is byte-exact, that encryption is real (the stored file is not
# a tar, and the wrong passphrase fails), that `.env` is parsed rather than sourced, and that
# the fetch side never mistakes a partial transfer for the newest backup.

set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
pass=0
fail=0
ok() { echo "ok   - $1"; pass=$((pass + 1)); }
bad() { echo "FAIL - $1"; fail=$((fail + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# rsync itself is not what is under test, and the self-hosted fleet has not been measured to
# carry it (scripts/check-workflow-runner-tools.mjs lists only tools measured absent). Where it
# is missing, a shim that performs the one call backup-offsite.sh makes - `rsync -t
# --partial-dir=D SRC DEST` - with cp stands in, and says so.
if [ -n "${OFFSITE_TEST_SHIM_RSYNC:-}" ] || ! command -v rsync >/dev/null; then
  mkdir -p "$work/bin"
  cat > "$work/bin/rsync" <<'SHIM'
#!/usr/bin/env bash
args=(); for a in "$@"; do case "$a" in -*) ;; *) args+=("$a");; esac; done
exec cp -p "${args[0]}" "${args[1]}"
SHIM
  chmod +x "$work/bin/rsync"
  PATH="$work/bin:$PATH"
  echo "offsite.test.sh: no rsync on this machine; using a cp shim for the transfer itself"
fi

# A completed backup, shaped as backup.sh writes one.
backups="$work/backups"
stamp=20260925T031500Z
mkdir -p "$backups/$stamp"
head -c 4096 /dev/urandom > "$backups/$stamp/postgres.dump"
printf '{"files":{}}\n' > "$backups/$stamp/manifest.json"
mkdir -p "$backups/20260924T031500Z"   # an older one, with no manifest: not a backup

remote="$work/remote"
mkdir -p "$remote"
printf 'correct horse battery staple\n' > "$work/passphrase"
printf 'wrong horse battery staple!!\n' > "$work/wrong"

# The env file carries a line that would run if it were sourced, and a secret that must not be
# exported to children. Neither may have any effect. KEEP is written the way people write
# .env files - an inline comment, and a CRLF line ending - which compose accepts, so this must.
cat > "$work/env" <<ENV
POSTGRES_PASSWORD=\$(touch $work/sourced)
CADRE_OFFSITE_TARGET="rsync:$remote"
CADRE_OFFSITE_KEEP=5    # remote copies to keep
ENV
printf 'CADRE_OFFSITE_S3_REGION=eu-west-1\r\n' >> "$work/env"

run_offsite() {
  env -u CADRE_OFFSITE_TARGET CADRE_ENV_FILE="$work/env" CADRE_BACKUP_DIR="$backups" "$@"
}

# --- plaintext round trip ------------------------------------------------------------------
out="$(run_offsite "$here/backup-offsite.sh" --upload-only "$backups/$stamp" 2>&1)"
status=$?
check "an upload to an rsync path succeeds" '[ "$status" -eq 0 ]'
check "the stored object is one tar named by the stamp" '[ -f "$remote/$stamp.tar" ]'
check ".env was parsed, not sourced" '[ ! -e "$work/sourced" ]'
check "no working directory is left in the backup dir" '[ -z "$(find "$backups" -maxdepth 1 -name ".offsite.*")" ]'

fetched="$(run_offsite "$here/backup-fetch.sh" 2>/dev/null)"
check "by default fetch unpacks beside the local backups, not over them" '[ "$fetched" = "$backups/fetched/$stamp" ] && [ -f "$fetched/manifest.json" ]'
fetched="$(cd "$work" && run_offsite "$here/backup-fetch.sh" -o fetch1 2>/dev/null)"
check "fetch prints the directory it unpacked" '[ "$fetched" = "$work/fetch1/$stamp" ]'
check "the fetched dump is byte-identical" 'cmp -s "$backups/$stamp/postgres.dump" "$work/fetch1/$stamp/postgres.dump"'
check "the fetched manifest is there for restore.sh to verify" '[ -f "$work/fetch1/$stamp/manifest.json" ]'

# --- the newest is chosen, and debris is not a candidate -----------------------------------
mkdir -p "$remote/.rsync-partial"
: > "$remote/.incoming-20991231T000000Z.tar"
cp "$remote/$stamp.tar" "$remote/20260101T000000Z.tar"
fetched="$(run_offsite "$here/backup-fetch.sh" -o "$work/fetch2" 2>/dev/null)"
check "fetch picks the newest real backup, not debris or an older one" '[ "$fetched" = "$work/fetch2/$stamp" ]'
listing="$(run_offsite "$here/backup-fetch.sh" --list 2>/dev/null)"
check "--list shows backups only" '[ "$(printf "%s\n" "$listing" | wc -l | tr -d " ")" = 2 ]'

# --- encrypted round trip ------------------------------------------------------------------
rm -rf "$remote" && mkdir -p "$remote"
out="$(CADRE_OFFSITE_PASSPHRASE_FILE="$work/passphrase" run_offsite "$here/backup-offsite.sh" --upload-only "$backups/$stamp" 2>&1)"
check "an encrypted upload succeeds" '[ $? -eq 0 ] && [ -f "$remote/$stamp.tar.enc" ]'
check "nothing unencrypted is stored beside it" '[ ! -e "$remote/$stamp.tar" ]'
check "the stored object is not a readable tar" '! tar -tf "$remote/$stamp.tar.enc" >/dev/null 2>&1'
check "the manifest's plaintext does not appear in the stored object" '! grep -qa "\"files\"" "$remote/$stamp.tar.enc" && grep -qa "\"files\"" "$backups/$stamp/manifest.json"'

run_offsite "$here/backup-fetch.sh" -o "$work/fetch3" >/dev/null 2>&1
check "fetching an encrypted backup without the passphrase fails" '[ $? -ne 0 ] && [ ! -e "$work/fetch3/$stamp" ]'
CADRE_OFFSITE_PASSPHRASE_FILE="$work/wrong" run_offsite "$here/backup-fetch.sh" -o "$work/fetch4" >/dev/null 2>&1
check "the wrong passphrase fails" '[ $? -ne 0 ] && [ ! -e "$work/fetch4/$stamp/manifest.json" ]'
fetched="$(CADRE_OFFSITE_PASSPHRASE_FILE="$work/passphrase" run_offsite "$here/backup-fetch.sh" -o "$work/fetch5" 2>/dev/null)"
check "the right passphrase restores the exact bytes" 'cmp -s "$backups/$stamp/postgres.dump" "$fetched/postgres.dump"'

# --- the env parser, directly ------------------------------------------------------------------
parsed="$(env -u CADRE_OFFSITE_KEEP -u CADRE_OFFSITE_S3_REGION bash -c '. "$1/offsite-lib.sh"; offsite_load_env "$2"; printf "%s|%s" "$CADRE_OFFSITE_KEEP" "$CADRE_OFFSITE_S3_REGION"' _ "$here" "$work/env")"
check "an inline comment and a CRLF are stripped as compose strips them" '[ "$parsed" = "5|eu-west-1" ]'
printf 'CADRE_OFFSITE_TARGET=s3://b/p#not-a-comment\n' > "$work/hash-env"
parsed="$(env -u CADRE_OFFSITE_TARGET bash -c '. "$1/offsite-lib.sh"; offsite_load_env "$2"; printf "%s" "$CADRE_OFFSITE_TARGET"' _ "$here" "$work/hash-env")"
check "a # with no space before it is part of the value" '[ "$parsed" = "s3://b/p#not-a-comment" ]'

# --- refusals --------------------------------------------------------------------------------
: > "$work/empty-env"
out="$(env -u CADRE_OFFSITE_TARGET CADRE_ENV_FILE="$work/empty-env" CADRE_BACKUP_DIR="$backups" "$here/backup-offsite.sh" --upload-only "$backups/$stamp" 2>&1)"
check "no target is refused by name" '[ $? -ne 0 ] && printf "%s" "$out" | grep -q CADRE_OFFSITE_TARGET'
out="$(CADRE_OFFSITE_TARGET=ftp://x CADRE_ENV_FILE="$work/empty-env" CADRE_BACKUP_DIR="$backups" "$here/backup-offsite.sh" --upload-only "$backups/$stamp" 2>&1)"
check "an unknown scheme is refused" '[ $? -ne 0 ] && printf "%s" "$out" | grep -q "s3:// or rsync:"'
out="$(CADRE_OFFSITE_KEEP=ten run_offsite "$here/backup-offsite.sh" --upload-only "$backups/$stamp" 2>&1)"
check "a non-numeric KEEP is refused" '[ $? -ne 0 ] && printf "%s" "$out" | grep -q KEEP'
printf 'short\nthe second line is long but openssl never reads it\n' > "$work/short"
out="$(CADRE_OFFSITE_PASSPHRASE_FILE="$work/short" run_offsite "$here/backup-offsite.sh" --upload-only "$backups/$stamp" 2>&1)"
check "a passphrase whose first line is under 16 characters is refused" '[ $? -ne 0 ]'
out="$(run_offsite "$here/backup-offsite.sh" --upload-only "$backups/20260924T031500Z" 2>&1)"
check "a directory with no manifest is not uploaded" '[ $? -ne 0 ] && [ ! -e "$remote/20260924T031500Z.tar" ]'
out="$(run_offsite "$here/backup-fetch.sh" '../etc' 2>&1)"
check "a stamp with path characters is refused" '[ $? -ne 0 ]'

echo
echo "offsite.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
