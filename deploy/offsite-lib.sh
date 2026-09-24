# Shared by backup-offsite.sh and backup-fetch.sh. Sourced, not executed.

# offsite_load_env FILE: export every CADRE_OFFSITE_* line of FILE that the environment does not
# already set. Parsed, not sourced: `.env` is compose's file, and sourcing it would execute
# whatever a value happens to contain and export every secret in it into this script's
# children. Read the way compose reads it, for the parts that matter: a value wrapped in one
# pair of single or double quotes is taken literally; an unquoted one loses a trailing
# ` # comment`, trailing whitespace and a CRLF's `\r`. Nothing else is interpreted.
offsite_load_env() {
  local file="$1" line key value
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in CADRE_OFFSITE_*=*) ;; *) continue;; esac
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in *[!A-Z0-9_]*) continue;; esac
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}";;
      \'*\') value="${value#\'}"; value="${value%\'}";;
      *)
        # An unquoted `#` starts a comment only after whitespace, as in compose: a URL
        # fragment or a `#` inside a value is kept.
        value="${value%%[[:space:]]#*}"
        value="${value%"${value##*[![:space:]]}"}"
        ;;
    esac
    if [ -z "${!key+x}" ]; then export "$key=$value"; fi
  done < "$file"
}

# offsite_abspath PATH: PATH made absolute against the directory the script was *invoked* from
# (CADRE_OFFSITE_CALLER_PWD), since both scripts cd into deploy/ before they read their
# arguments. An empty PATH stays empty.
offsite_abspath() {
  case "$1" in
    ''|/*) printf '%s' "$1" ;;
    *) printf '%s/%s' "${CADRE_OFFSITE_CALLER_PWD:-$PWD}" "$1" ;;
  esac
}

# offsite_passphrase_ok FILE: the passphrase openssl will use is the file's *first line*
# (`-pass file:`), so that is what is measured - not the file, whose newline would count.
offsite_passphrase_ok() {
  local first
  IFS= read -r first < "$1" || [ -n "$first" ]
  [ "${#first}" -ge 16 ]
}

# offsite_aws ARGS...: the AWS CLI, from a pinned container, with stdin attached. Credentials go
# in as environment variables by name (`-e NAME`, no value on the command line), so they are not
# in this host's process list.
offsite_aws() {
  # The two checksum settings restore the pre-2.23 behaviour of sending a checksum only where
  # the API requires one. Since 2.23 the CLI adds CRC trailers (aws-chunked) to every upload by
  # default, which several S3-compatible stores reject; AWS itself accepts either.
  local args=(run --rm -i
    -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION
    -e AWS_EC2_METADATA_DISABLED=true
    -e AWS_REQUEST_CHECKSUM_CALCULATION=when_required
    -e AWS_RESPONSE_CHECKSUM_VALIDATION=when_required)
  if [ -n "${CADRE_OFFSITE_DOCKER_NETWORK:-}" ]; then args+=(--network "$CADRE_OFFSITE_DOCKER_NETWORK"); fi
  args+=("$AWS_IMAGE")
  if [ -n "${CADRE_OFFSITE_S3_ENDPOINT:-}" ]; then args+=(--endpoint-url "$CADRE_OFFSITE_S3_ENDPOINT"); fi
  AWS_ACCESS_KEY_ID="${CADRE_OFFSITE_S3_ACCESS_KEY_ID:-}" \
  AWS_SECRET_ACCESS_KEY="${CADRE_OFFSITE_S3_SECRET_ACCESS_KEY:-}" \
  AWS_DEFAULT_REGION="${CADRE_OFFSITE_S3_REGION:-us-east-1}" \
  MSYS_NO_PATHCONV=1 docker "${args[@]}" "$@"
}
