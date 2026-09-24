# Shared by backup-offsite.sh and backup-fetch.sh. Sourced, not executed.

# offsite_load_env FILE: export every CADRE_OFFSITE_* line of FILE that the environment does not
# already set. Parsed, not sourced: `.env` is compose's file, and sourcing it would execute
# whatever a value happens to contain and export every secret in it into this script's
# children. A value may be wrapped in one pair of single or double quotes, which are removed;
# nothing else is interpreted.
offsite_load_env() {
  local file="$1" line key value
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in CADRE_OFFSITE_*=*) ;; *) continue;; esac
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in *[!A-Z0-9_]*) continue;; esac
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}";;
      \'*\') value="${value#\'}"; value="${value%\'}";;
    esac
    if [ -z "${!key+x}" ]; then export "$key=$value"; fi
  done < "$file"
}

# offsite_aws ARGS...: the AWS CLI, from a pinned container, with stdin attached. Credentials go
# in as environment variables by name (`-e NAME`, no value on the command line), so they are not
# in this host's process list.
offsite_aws() {
  local args=(run --rm -i
    -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION
    -e AWS_EC2_METADATA_DISABLED=true)
  if [ -n "${CADRE_OFFSITE_DOCKER_NETWORK:-}" ]; then args+=(--network "$CADRE_OFFSITE_DOCKER_NETWORK"); fi
  args+=("$AWS_IMAGE")
  if [ -n "${CADRE_OFFSITE_S3_ENDPOINT:-}" ]; then args+=(--endpoint-url "$CADRE_OFFSITE_S3_ENDPOINT"); fi
  AWS_ACCESS_KEY_ID="${CADRE_OFFSITE_S3_ACCESS_KEY_ID:-}" \
  AWS_SECRET_ACCESS_KEY="${CADRE_OFFSITE_S3_SECRET_ACCESS_KEY:-}" \
  AWS_DEFAULT_REGION="${CADRE_OFFSITE_S3_REGION:-us-east-1}" \
  MSYS_NO_PATHCONV=1 docker "${args[@]}" "$@"
}
