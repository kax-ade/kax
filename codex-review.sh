#!/bin/sh
set -e
cd "$(dirname "$0")"
OPENAI_API_KEY=$(C:/Users/ADMIN/AppData/Local/Programs/Python/Python311/python.exe -c "import json;print(json.load(open(r'C:/Users/ADMIN/.codex/auth.json'))['OPENAI_API_KEY'])")
export OPENAI_API_KEY
CODEX="C:/Users/ADMIN/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"
{
  echo "Review the diff below. Do not run any commands or read any files."
  echo "Context you need but cannot see: cadred::providers::ProvidersStore::session_env dispatches on"
  echo "the stored mode -- 'cli' injects nothing, 'settings-file' returns settings_file_env(vendor),"
  echo "'profile' returns the active profile's endpoint+token, and any unknown mode injects nothing."
  echo "settings_file_env reads ~/.claude/settings.json's env block (allowlist ANTHROPIC_BASE_URL,"
  echo "ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY) for claude, and ~/.codex/config.toml's selected"
  echo "provider base_url plus ~/.codex/auth.json's OPENAI_API_KEY for codex. ProviderProfile and the"
  echo "new ProviderSettingsFile deliberately carry hasToken:boolean and no token field."
  echo
  echo "Hunt for: key material reaching the page or a log, a panel that still implies sessions will"
  echo "use a credential they will not, a path shown for a file that is not the one read, and a"
  echo "vendor-file write sneaking in. Also: an oracle for a secret, an i18n key declared in one"
  echo "catalog and not the other, and a test that would pass without the change it names."
  echo "Give a ranked, specific defect list with a file anchor per item. Not a verdict."
  echo
  git diff main...HEAD -- crates/cadred packages/client/src packages/protocol/src
} | "$CODEX" exec -c model="gpt-5.6-sol" --sandbox read-only -
