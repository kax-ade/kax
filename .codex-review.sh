#!/usr/bin/env bash
# Scratch: pipe the daemon-side diff into Codex for an independent review. Deleted before the PR.
set -uo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

CODEX="C:/Users/ADMIN/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"
OPENAI_API_KEY="$(python -c "import json;print(json.load(open('C:/Users/ADMIN/.codex/auth.json'))['OPENAI_API_KEY'])")"
export OPENAI_API_KEY

{
  cat <<'PROMPT'
Review the Rust diff below. Do not run commands and do not read files -- you have no filesystem
access.

WHAT THIS IS

A daemon seals a per-session key grant to device public keys it reads from
`GET /machines/:id/owner`, which is the relay's own device table -- so a relay inserting a row of
its own would be sealed the session key. A device certificate is the account root's signature over
a device key; the root's secret half never reaches a server, so a relay can serve certificates and
cannot forge one.

This diff adds:
* `Binding.ownerRecoveryPublicKey` -- the root pinned at enrolment, per machine.
* `audit_owner_devices(pinned, machine_id, owner) -> Vec<String>` -- a PURE function returning log
  lines, called from `refresh_grantees`.

CONTEXT (verified, take as given):
* This is deliberately WARN-ONLY. Nothing is refused. No backfill of certificates is possible
  because only a device holding the account root can sign one, so the whole fleet is uncertified on
  the day this ships and refusing would stop sealing to every device at once.
* Empty pin means "nothing pinned", never "pin the empty string". `forwarder_options` maps empty to
  `None`.
* The verifier (`verify_device_cert`) and its canonical form landed in a previous PR and are fenced
  by a frozen cross-language vector; assume they are correct.
* The new binding field is last in declaration order so an older version's file stays a prefix.

HUNT SPECIFICALLY FOR:
1. Anything in the audit that could report a FALSE alarm -- a line emitted for a state that is
   actually fine. A warn-only feature that cries wolf gets filtered out and then the real signal is
   lost, so this is the top concern.
2. The reverse: a state that should produce a line and does not.
3. Whether the pin's stated guarantee ("cannot lie differently later") is actually delivered by
   where the value is read and written, or whether there is a gap -- e.g. nothing ever WRITES the
   pin, so it is always empty in practice.
4. Log hygiene: any path where key material, a token, or a secret could reach a line.
5. Anything in the doc comments or the commit-level claims that is factually wrong about the code.

Ranked, specific defect list with a file anchor and a concrete failing scenario each. Say
explicitly if a category is clean.

DIFF:
PROMPT
  git diff origin/main -- crates/
} | "$CODEX" exec -c model="gpt-5.6-sol" --sandbox read-only - 2>&1
