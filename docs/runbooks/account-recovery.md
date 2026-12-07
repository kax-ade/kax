# Account Recovery & Case C Runbook

This runbook documents what to do when no copy of an account's root key (`usk` / `recoverySecretKey`)
can be opened (**Case C recovery**), what **cannot** work by cryptographic design, and how to run
**rung 4 account reset** (`#996 §4`).

---

## Before resetting: check every surviving copy (Case C triage)

Do **not** restart a running `cadred` daemon or delete `~/.cadre` while investigating:

1. **A running daemon holds live session keys (`K_s`) in RAM.** Restarting it drops them permanently.
   Re-export or copy any local transcripts (`~/.cadre/transcripts/` and vendor transcript directories)
   first.
2. **Check `~/.cadre/accounts/` and `~/.cadre/accounts.bak-*`.** CADRE keeps the newest
   `accounts.bak-*` backup and any older backup holding a key not present elsewhere. Note that
   `cadre logout` intentionally keeps `usk` and `recoverySecretKey` on disk/keychain.
3. **Check OS backups and snapshots:** Time Machine (macOS), File History / Volume Shadow Copies
   (Windows), synced home folders (OneDrive / Dropbox / iCloud), or VM snapshots.
4. **Check forgotten devices:** run `GET /auth/devices` (or view Settings → Account → Devices) to see
   whether another enrolled laptop, desktop, or CLI host still holds the root key or a `UserRecoveryWrap`.
5. **Local-only recovery-code wrap attempts:** if you remember approximate candidates for a lost
   recovery code, fetch the `recoveryCodeWrap` (`GET /auth/recovery/code-wrap`) once and test
   candidates **strictly offline on your own machine** against Argon2id + NaCl secretbox. Candidate
   guesses must never be sent to the relay.
6. **Reconstruct instead of decrypt:** a machine's own session history is stored in plaintext on its
   local disk (`~/.cadre/transcripts/` and vendor files). After resetting your root key, you can
   re-archive local plaintext transcripts as new archives under a fresh `keyId`.

## What cannot work (by cryptographic design)

- **Retroactively adding an organization or guardian recipient to an existing `ArchiveKeyWrap` is
  impossible.** Each archive session key `K_s` is sealed to recipient public keys at archive creation
  time; without holding either `K_s` or a private key corresponding to an existing wrap, neither the
  relay nor a workspace admin can mint a new wrap for an existing archive. Org or guardian escrow must
  be configured **before** key loss.

---

## Rung 4: Account Reset (identity reset without data recovery)

When no copy of the root key survives, rung 4 lets the user reset their recovery identity while
keeping their account ID and workspace memberships:

- **API:** `POST /auth/recovery/reset` (authenticated user token, `confirmReset: true`, newly minted
  `recoveryPublicKey` and `recoveryCodeWrap`, optional `keepCurrentDeviceId` and `deviceWraps`).
- **CLI:** `cadre account reset --confirm-reset` (or `cadre accounts reset --confirm-reset`; add
  `--relay <url>` / `--user <id>` on multi-account hosts, or `--revoke-this-device` to revoke the
  calling device too).
- **Desktop GUI:** Settings → Account → **Reset recovery identity**.

### What rung 4 does atomically

1. Replaces `User.recoveryPublicKey`, `User.recoveryCodeWrap`, and `UserRootWrap` with the newly
   minted root keypair.
2. Clears all previous `UserRecoveryWrap` and `RecoveryShare` rows (sealed to the lost root).
3. Revokes all other live devices (`Device.revokedAt = now()`), clears their refresh tokens and
   `KeyGrant`s, and records device tombstones in `api.resource_tombstone`.
4. De-registers all machines owned by the account (and their shares, grants, checkouts, sessions,
   and fences) and tombstones them in `api.resource_tombstone`. Machines must be re-enrolled under
   the new root.
5. **Honestly tombstones unopenable archives:** records a `resource_tombstone` entry
   (`resource_kind = 'session_archive'`, `reason = 'root_key_lost'`,
   `detail.message = "encrypted with a key that no longer exists"`) for every existing archive owned
   by the account, preserving plaintext routing metadata so readers see an honest explanation rather
   than a generic decryption failure.
6. Bumps the user's authorization epoch (`authorization.epoch.bumped`) so pre-reset tokens cannot
   outlive the reset.

---

## Prevention

- **Export your recovery key now** (`cadre account export-recovery-key --out <file>` or Settings →
  Account → **Export recovery key**) and store it in a password manager, then delete the file.
- **OS credential vault custody** (`docs/state-directory.md`) protects local keys at rest on desktop
  hosts (`CADRE_CREDENTIAL_VAULT=auto|keychain|file`).
- **Future hardware & escrow options** (not yet implemented): WebAuthn PRF / TPM 2.0 / Secure Enclave
  wrapping of the root key, cross-device secret sharing across a user's own devices, delayed
  device-notified server escrow, HSM escrow with attempt limits, and threshold escrow across
  independent operators.
