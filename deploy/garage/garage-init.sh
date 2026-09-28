#!/bin/sh
# Provision the bundled Garage (#997): the single-node layout, the stack's S3 key and its
# buckets. Run by the `garage-init` one-shot in docker-compose.yml after `garage` is healthy;
# cadre-relay and cadre-registry wait for it to exit 0.
#
# **Idempotent, and that is the contract.** It runs on every `docker compose up`, so every step
# first reads what exists and changes only what is missing: a layout already applied is left
# alone, an existing key is checked rather than re-imported (Garage refuses a second import of
# an id), an existing bucket is reused, and the grant is re-applied (a no-op when present).
#
# Everything goes through Garage's admin API v2 (the `[admin]` section of garage.toml), because
# the Garage image has no shell to run its own CLI from. This container is `alpine`, so the
# tools are busybox's: `sh`, `wget`, `grep`, `sed`. `curl` is used instead when present, which
# is only so the same script can be exercised outside the container.
#
# Environment (from .env, via compose):
#   GARAGE_ADMIN_TOKEN                     required; Garage's admin token (32+ characters)
#   S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY the key to import; both or neither
#   S3_BUCKET, S3_REGISTRY_BUCKET          the buckets to create and grant; each optional
#   GARAGE_CAPACITY                        layout capacity in bytes (a weight, not a quota)
#   GARAGE_ADMIN_URL                       default http://garage:3903
#
# No secret is ever printed: not the admin token, not the S3 secret, not a response that
# carries one (GetKeyInfo is asked for the secret only to compare it, and its body is
# discarded).

set -eu

ADMIN_URL="${GARAGE_ADMIN_URL:-http://garage:3903}"
CAPACITY="${GARAGE_CAPACITY:-1000000000000}"
TOKEN="${GARAGE_ADMIN_TOKEN:-}"
KEY_ID="${S3_ACCESS_KEY_ID:-}"
KEY_SECRET="${S3_SECRET_ACCESS_KEY:-}"

log() { echo "garage-init: $*"; }
die() { echo "garage-init: $*" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# ---------------------------------------------------------------------------------------------
# Refuse bad input before touching Garage, naming the variable to fix.
# ---------------------------------------------------------------------------------------------

[ -n "$TOKEN" ] || die "GARAGE_ADMIN_TOKEN is not set (openssl rand -base64 32)"
[ "${#TOKEN}" -ge 32 ] || die "GARAGE_ADMIN_TOKEN must be at least 32 characters (openssl rand -base64 32)"
case "$CAPACITY" in *[!0-9]*|'') die "GARAGE_CAPACITY must be a number of bytes, got '$CAPACITY'";; esac

if [ -n "$KEY_ID" ] || [ -n "$KEY_SECRET" ]; then
  [ -n "$KEY_ID" ] && [ -n "$KEY_SECRET" ] || die "set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither"
  # Garage's own import rules (src/model/key_table.rs, Key::import), checked here so the
  # refusal names the variable instead of arriving as an admin API 400.
  [ "${#KEY_ID}" -ge 8 ] || die "S3_ACCESS_KEY_ID must be at least 8 characters for Garage"
  case "$KEY_ID" in *[!A-Za-z0-9._-]*) die "S3_ACCESS_KEY_ID may contain only letters, digits, '.', '_' and '-' for Garage";; esac
  [ "${#KEY_SECRET}" -ge 16 ] || die "S3_SECRET_ACCESS_KEY must be at least 16 characters"
  # Graphic ASCII only (U+0021-U+007E): no spaces, no control characters, nothing non-ASCII.
  # The bracket expression is spelled out as a range of the two end characters.
  if printf '%s' "$KEY_SECRET" | LC_ALL=C grep -q '[^!-~]'; then
    die "S3_SECRET_ACCESS_KEY may contain only printable ASCII without spaces for Garage"
  fi
fi

# S3's bucket-naming rule, as the MinIO entrypoint enforced it: lowercase alphanumeric, dots
# and hyphens, not starting or ending with a dot or hyphen, 3-63 characters.
check_bucket() {
  case "$2" in
    *[!a-z0-9.-]*|.*|-*|*.|*-) die "$1=$2 is not a valid S3 bucket name";;
  esac
  [ "${#2}" -ge 3 ] && [ "${#2}" -le 63 ] || die "$1 must be 3-63 characters"
}
[ -z "${S3_BUCKET:-}" ] || check_bucket S3_BUCKET "$S3_BUCKET"
[ -z "${S3_REGISTRY_BUCKET:-}" ] || check_bucket S3_REGISTRY_BUCKET "$S3_REGISTRY_BUCKET"
# One bucket for both is wrong: cadre-archives holds end-to-end-encrypted transcript chunks under
# a retention sweep, the registry's holds public artefacts nothing sweeps.
if [ -n "${S3_BUCKET:-}" ] && [ "${S3_BUCKET:-}" = "${S3_REGISTRY_BUCKET:-}" ]; then
  die "S3_BUCKET and S3_REGISTRY_BUCKET name the same bucket (${S3_BUCKET}); refusing"
fi

# JSON string escaping for a value we interpolate: backslash and double quote. Every other value
# placed into a body is restricted above to characters that need none.
json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

# ---------------------------------------------------------------------------------------------
# api METHOD ENDPOINT [BODY] -> the response body in $tmp/body, the HTTP status in $STATUS.
# Never exits on an HTTP error: the caller decides what a 404 means.
# ---------------------------------------------------------------------------------------------

STATUS=""
api() {
  method="$1"; endpoint="$2"; body="${3:-}"
  : > "$tmp/body"; : > "$tmp/err"
  if command -v curl >/dev/null 2>&1; then
    if [ "$method" = POST ]; then
      STATUS="$(curl -sS --noproxy '*' -o "$tmp/body" -w '%{http_code}' -X POST \
        -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
        --data-binary "$body" "$ADMIN_URL$endpoint" 2>"$tmp/err")" || STATUS=000
    else
      STATUS="$(curl -sS --noproxy '*' -o "$tmp/body" -w '%{http_code}' \
        -H "Authorization: Bearer $TOKEN" "$ADMIN_URL$endpoint" 2>"$tmp/err")" || STATUS=000
    fi
  else
    # busybox wget exits non-zero on any 4xx/5xx and says so on stderr as `HTTP/1.1 404 ...`;
    # with -S it also prints the status line of a success there. The last one wins.
    #
    # `--proxy=off`: busybox wget honours an injected http_proxy (Docker Desktop sets one when
    # the host has a system proxy) and ignores NO_PROXY, so without it the admin requests - and
    # the bearer token on them - would go to that proxy. The repo's own healthchecks do the same.
    if [ "$method" = POST ]; then
      wget -q -S --proxy=off -O "$tmp/body" --header "Authorization: Bearer $TOKEN" \
        --header 'Content-Type: application/json' --post-data "$body" \
        "$ADMIN_URL$endpoint" 2>"$tmp/err" || true
    else
      wget -q -S --proxy=off -O "$tmp/body" --header "Authorization: Bearer $TOKEN" \
        "$ADMIN_URL$endpoint" 2>"$tmp/err" || true
    fi
    STATUS="$(grep -o 'HTTP/[0-9.]* [0-9][0-9][0-9]' "$tmp/err" | tail -n 1 | sed 's/.* //')"
    [ -n "$STATUS" ] || STATUS=000
  fi
  # A transfer that did not complete leaves no body behind: a partial GetKeyInfo response can
  # hold the secret, and `expect` quotes the body of whatever failed.
  if [ "$STATUS" = 000 ]; then : > "$tmp/body"; fi
  # Garage pretty-prints its JSON (`"id": "..."`). Every value matched below - hex ids,
  # versions, `null`, and the S3 secret, which is refused above if it holds whitespace - has
  # none of its own, so a whitespace-free copy is safe to match against with fixed patterns.
  tr -d ' \t\r\n' < "$tmp/body" > "$tmp/compact"
}

# expect STATUS... - die unless $STATUS is one of them, quoting Garage's error (never a secret:
# admin API error bodies name the failure, not the request).
expect() {
  for ok in "$@"; do [ "$STATUS" = "$ok" ] && return 0; done
  # Never the body of a request that asked for a secret, whatever it answered.
  case "$endpoint" in
    *showSecretKey*) die "$method ${endpoint%%\?*} answered HTTP $STATUS" ;;
  esac
  die "$method $endpoint answered HTTP $STATUS: $(head -c 300 "$tmp/body" 2>/dev/null) $(head -c 200 "$tmp/err" 2>/dev/null)"
}

# The first 64-hex `"id":"..."` in the body: a node id in GetClusterStatus, a bucket id in
# GetBucketInfo and CreateBucket (the keys listed there are `accessKeyId`, never 64 hex).
first_hex_id() { grep -o '"id":"[0-9a-f]\{64\}"' "$tmp/compact" | head -n 1 | sed 's/"id":"\(.*\)"/\1/'; }

# ---------------------------------------------------------------------------------------------
# 1. Wait for the daemon. GetClusterStatus answers as soon as the admin API is up, layout or not
#    (/health does not: it reports 503 until a layout gives the cluster a quorum).
# ---------------------------------------------------------------------------------------------

i=0
while :; do
  api GET /v2/GetClusterStatus
  [ "$STATUS" = 200 ] && break
  [ "$STATUS" = 401 ] || [ "$STATUS" = 403 ] && die "the admin API refused GARAGE_ADMIN_TOKEN (HTTP $STATUS); it must equal the token garage was started with"
  i=$((i + 1))
  [ "$i" -lt 60 ] || die "Garage's admin API at $ADMIN_URL did not answer within 60s (last status $STATUS)"
  sleep 1
done

# ---------------------------------------------------------------------------------------------
# 2. The layout: assign this single node once. A node without a role reports `"role":null`.
# ---------------------------------------------------------------------------------------------

node_id="$(first_hex_id)"
[ -n "$node_id" ] || die "GetClusterStatus named no node id"
if grep -q '"role":null' "$tmp/compact"; then
  api GET /v2/GetClusterLayout; expect 200
  version="$(grep -o '"version":[0-9]*' "$tmp/compact" | head -n 1 | sed 's/.*://')"
  [ -n "$version" ] || die "GetClusterLayout reported no version"
  api POST /v2/UpdateClusterLayout "{\"roles\":[{\"id\":\"$node_id\",\"zone\":\"dc1\",\"capacity\":$CAPACITY,\"tags\":[]}]}"
  expect 200
  api POST /v2/ApplyClusterLayout "{\"version\":$((version + 1))}"
  expect 200
  log "applied layout version $((version + 1)) with node ${node_id%"${node_id#????????????????}"}"
else
  log "layout already assigns node ${node_id%"${node_id#????????????????}"}; left alone"
fi

# With a layout, /health turns 200 once the node holds its partitions; buckets and keys written
# before that would be refused for want of a quorum.
i=0
while :; do
  api GET /health
  [ "$STATUS" = 200 ] && break
  i=$((i + 1))
  [ "$i" -lt 60 ] || die "Garage did not report healthy within 60s after the layout (last status $STATUS)"
  sleep 1
done

# ---------------------------------------------------------------------------------------------
# 3. The key. Imported once; afterwards only compared, because Garage refuses a second import of
#    an id (KeyAlreadyExists) and a secret changed in .env would otherwise fail every S3 call
#    later with a signature error that names nothing.
# ---------------------------------------------------------------------------------------------

if [ -n "$KEY_ID" ]; then
  api GET "/v2/GetKeyInfo?id=$KEY_ID&showSecretKey=true"
  if [ "$STATUS" = 200 ]; then
    if grep -qF "\"secretAccessKey\":\"$(json_escape "$KEY_SECRET")\"" "$tmp/compact"; then
      log "key $KEY_ID exists with the secret in .env"
    else
      : > "$tmp/body"; : > "$tmp/compact"
      die "key $KEY_ID exists in Garage with a different secret than S3_SECRET_ACCESS_KEY; Garage cannot re-import an id, so restore the old secret in .env or delete the key (admin API DeleteKey) and re-run"
    fi
    : > "$tmp/body"; : > "$tmp/compact"
  else
    expect 404
    api POST /v2/ImportKey "{\"accessKeyId\":\"$KEY_ID\",\"secretAccessKey\":\"$(json_escape "$KEY_SECRET")\",\"name\":\"cadre\"}"
    expect 200
    : > "$tmp/body"; : > "$tmp/compact"
    log "imported key $KEY_ID"
  fi
fi

# ---------------------------------------------------------------------------------------------
# 4. Buckets, each granted to the key (read, write, owner). AllowBucketKey only adds, so running
#    it again is a no-op.
# ---------------------------------------------------------------------------------------------

provision_bucket() {
  name="$1"
  api GET "/v2/GetBucketInfo?globalAlias=$name"
  if [ "$STATUS" = 200 ]; then
    bucket_id="$(first_hex_id)"
    log "bucket $name exists"
  else
    expect 404
    api POST /v2/CreateBucket "{\"globalAlias\":\"$name\"}"
    expect 200
    bucket_id="$(first_hex_id)"
    log "created bucket $name"
  fi
  [ -n "$bucket_id" ] || die "Garage returned no id for bucket $name"
  if [ -n "$KEY_ID" ]; then
    api POST /v2/AllowBucketKey "{\"bucketId\":\"$bucket_id\",\"accessKeyId\":\"$KEY_ID\",\"permissions\":{\"read\":true,\"write\":true,\"owner\":true}}"
    expect 200
    log "granted $KEY_ID read/write/owner on $name"
  fi
}

[ -z "${S3_BUCKET:-}" ] || provision_bucket "$S3_BUCKET"
[ -z "${S3_REGISTRY_BUCKET:-}" ] || provision_bucket "$S3_REGISTRY_BUCKET"

log "done"
