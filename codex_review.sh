#!/bin/sh
set -e
OPENAI_API_KEY=$("C:/Users/ADMIN/AppData/Local/Programs/Python/Python311/python.exe" -c "import json;print(json.load(open(r'C:/Users/ADMIN/.codex/auth.json'))['OPENAI_API_KEY'])")
export OPENAI_API_KEY
CODEX="C:/Users/ADMIN/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"
{
  echo "Review the diff below. Do not run any commands or read any files."
  echo "It adds a compare-and-swap version token to CADRE's machine.providers.write, mirroring an"
  echo "existing one on machine.models.write. providers.json holds provider profiles INCLUDING API"
  echo "tokens; the read shape ProviderProfile deliberately has no token field, only hasToken."
  echo "ProviderProfileInput distinguishes an ABSENT token (keep the stored one) from \"\" (clear it)."
  echo
  echo "Hunt for: a version token derived from or exposing a secret, a refusal path that collapses"
  echo "absent-token vs cleared-token, a retried write that now conflicts with itself, an assumption"
  echo "that CADRE last wrote the file, a token left behind by a discarded configuration, and file"
  echo "permissions weakened from 0600. Also: any way the read side and the write side could compute"
  echo "the version differently and wedge the setting permanently."
  echo
  echo "Give a specific, ranked defect list with a file/section anchor per item. Not a verdict."
  echo
  git diff main...HEAD
} | "$CODEX" exec -c model="gpt-5.6-sol" --sandbox read-only -
