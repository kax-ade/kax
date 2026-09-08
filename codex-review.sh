#!/usr/bin/env bash
# Scratch: pipe the slice-4 diff to Codex for an independent pass. Deleted after use.
set -uo pipefail
cd "$(dirname "$0")"

CODEX="C:/Users/ADMIN/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"
# The CLI 401s on a missing key even with ~/.codex/auth.json present.
export OPENAI_API_KEY="$(python -c "import json,os;print(json.load(open(os.path.expanduser('~/.codex/auth.json')))['OPENAI_API_KEY'])")"

{
  cat <<'PROMPT'
Review the diff below. Do not run any commands and do not read any files -- you have no
filesystem access here, so everything you need is in this message.

CONTEXT (not in the diff, take as given):
- CADRE: Rust daemon (crates/), Go relay (services/api/), TypeScript desktop client (packages/).
- Key hierarchy: each account has an immutable recovery keypair USK/UPK. `User.recoveryPublicKey`
  is UPK, served by the relay. A device that "holds the root" holds USK. Session keys are sealed
  per device, independently of USK.
- A *device certificate* is `sign(USK, canonicalJson({userId, deviceId, devicePublicKey, upk,
  issuedAt}))`. The relay stores and serves it and cannot forge one. A daemon pins the owner's UPK
  at enrolment (`Binding.owner_recovery_public_key`) and verifies certificates against the pin.
- `GET /machines/{id}/owner` returns MachineOwnerResponse { userId, publicKey, devices?:
  DeviceKey[], displayName, upk? }. `grants::devices_of(devices, public_key)` maps that to seal
  targets and takes a legacy fallback to `public_key` when `devices` is None **or empty**.
- `PUT /auth/devices/{id}/cert` is gated on ownership (the device belongs to the token's user), not
  on self, so an approver can certify another of its own user's devices. Verified in the Go source.
- BEFORE this change: the client's `fulfilMissingWraps` sealed USK to every device the relay listed
  as missing a wrap, on every sign-in by a root holder, with no consent. The *consuming* half
  (`GET /auth/recovery/wrap/{deviceId}`) had no caller at all, so an approved device still demanded
  a recovery code. Both halves are addressed here: the auto-escrow is deleted and replaced by
  `approveDevice` (one named device, from a button), and `claimApproval` reads the wrap.
- `deviceSas(userId, devicePublicKey)` = first 20 bits of sha512("cadre-device-sas <userId> " ||
  b64decode(key)), rendered XXX-XXX. Never transmitted; compared by eye across two screens.

HUNT SPECIFICALLY FOR:
1. Any way a hostile or buggy relay still gets the account root sealed to a key it controls.
2. Lockout: any input where the daemon's new refusal seals to nothing, or refuses the owner's only
   working device, on an account that is behaving normally.
3. The `admit_owner_devices` empty-list interaction with `devices_of`'s empty-list fallback.
4. React correctness in the two new components: stale closures, effects that restart per render,
   state set after unmount, a poll that stacks requests or stops silently.
5. Anything where a screen displays a code that is NOT a fingerprint of the key actually being
   sealed to -- that would pass a screenshot review and defeat the mechanism.
6. Missing i18n mirror keys, or English strings that assert something the code does not do.

Give a specific, ranked defect list. One file/line anchor per item, and for each a concrete
failure scenario (inputs/state -> wrong outcome). If you find nothing in a category, say so
explicitly rather than padding. Do not give an overall verdict.

DIFF:
PROMPT
  git diff origin/main...HEAD
  git diff
} | "$CODEX" exec -c model="gpt-5.6-sol" --sandbox read-only - 2>&1 | tail -150
