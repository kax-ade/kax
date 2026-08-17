# Machine-side multi-account store — Design Spec

**Date:** 2026-08-17
**Status:** Design, implementing §A of issue #203.
**Scope:** Let one machine hold several relay accounts on disk, with a safe migration from
today's single `user.json`. The first slice of #203; the switcher in #194 cannot be reached
without it.
**Components touched:** `cadred` (`crates/cadred/src/paths.rs`), `cli`
(`crates/cadre-cli/src/verbs/*`).

---

## 1. The problem

`~/.cadre/user.json` holds exactly one `(relayUrl, userId, publicKey, secretKey,
displayName)` — `crates/cadred/src/paths.rs:158-172`. Five verbs read it as "who am I"
(`attach_verb.rs:53`, `enroll_verb.rs:422`, `login_verb.rs:174`, `ps_verb.rs:48,73`,
`spawn_verb.rs:107`), and `cadre login` to a second account overwrites the first —
`login_verb.rs:61` says so in the refusal it prints.

Separately, `Binding` (`paths.rs:145-156`) carries `bindingId, relayUrl, machineId,
publicKey, secretKey, workspaceId` and **no account**. With one human per machine that was
unambiguous; with several, nothing says which account owns a binding.

## 2. Decisions

| # | Decision |
|---|---|
| A1 | **`accountId = sha256("{relayUrl}\|{userId}")[..12]`**, lower-case hex — the same construction as `binding_id_for` (`pair.rs:61-63`), because both are file names and the symmetry is the point. |
| A2 | **No relay-URL canonicalisation, deliberately.** `binding_id_for` hashes the raw string, so canonicalising here alone would make the two ids disagree about what one relay is; canonicalising *both* would change every existing `bindings/<id>.json` name and silently un-pair every paired machine — the hazard `read_bindings` already warns about at `paths.rs:248-257`. Two spellings of one relay therefore yield two accounts, exactly as they already yield two bindings. A pre-existing property, not one this introduces. |
| A3 | **One file per account: `accounts/<accountId>.json`**, mirroring `bindings/`. Same `write_private_json` (0600 where the OS has modes), same "invalid file is skipped with a log, never fatal" rule as `read_bindings`. |
| A4 | **The active pointer lives at `<configDir>/active-account.json`, not under `accounts/`.** Under `accounts/` it would be picked up by the `accounts/*.json` scan and parsed as a malformed account on every read. |
| A5 | **Keyed on `userId`, not on the device key.** An account's id therefore survives key rotation, so a re-login reattaches to the same record rather than orphaning it — which is what makes #203's decision 6 (reuse the stored key, never auto-revoke) implementable. |
| A6 | **`user.json` is migrated, not refused, and not deleted.** Copied into `accounts/` and made active; the original stays. Non-destructive because the secret key it holds is a *decryption* key for archive grants (#203 decision 5), so a migration that loses it forfeits the account's archives. Staying put also makes the migration trivially re-runnable and reversible. |
| A7 | **One resolution point.** `resolve_account(config_dir, relay_url_override)` replaces every `read_user_config` call in the verbs, so "who am I" is answered in one place instead of five. |
| A8 | **Ambiguity is refused, not guessed.** Two accounts on one relay with a `--relay` override and no other discriminator is an error naming both `accountId`s, because picking one would silently act as the wrong identity. The same refusal gates `cadre login --key`, which spends an auth key and stamps a binding — `--machine-only` remains the way to enrol without naming an identity. |
| A9 | **An override matching *no* account is not an error.** It stays a pure URL override and the active account is used, which is exactly what `--relay` has always meant. Refusing would catch a typo at the cost of breaking anyone reaching one relay by a second name. Relay URLs are compared with one trailing slash absorbed (`same_relay_url`), the comparison `cadre login` has always used — an exact match would fail to select the account that command wrote. |
| A10 | **A re-login reuses the keypair already stored** for that `(relayUrl, userId)`, and never revokes. The freshly minted device stays registered on the relay, harmlessly; what must not happen is storing it over the old secret, because archive grants are sealed to device keys (#180) and replacing it forfeits every archive sealed to the old one with no error until a transcript is opened. `userId` is only known after the poll, so the mint cannot be made conditional — the reuse happens at the write. |
| A11 | **A corrupt active account refuses rather than falling back.** `read_accounts` skips a file it cannot parse, so without this the sole readable account looks like "the one obvious successor" and the command silently runs as an identity nobody chose. `ActiveAccountUnreadable` is a distinct refusal from `ActiveAccountGone`. |
| A12 | **`append_account` refuses to overwrite a *different* identity** behind the same truncated id. 48 bits collide rarely, and the cost of a collision is a replaced secret key and unreadable archives, so it is refused loudly rather than designed around. Rewriting the *same* identity stays an update. |
| A13 | **A migration that cannot be persisted still resolves.** `migrate_user_config` returns the legacy identity even when the write fails, and `resolve_account` uses it, so a machine that worked yesterday does not report itself signed out because of a disk error. |

## 3. Shape

```rust
/// `accounts/<accountId>.json` — one relay account this machine is signed in to.
pub struct Account {
    pub account_id: String,
    pub relay_url: String,
    pub user_id: String,
    pub public_key: String,
    pub secret_key: String,
    pub display_name: String,
}
```

`UserConfig`'s five fields in their existing order, with `account_id` first the way
`Binding` leads with `binding_id`. No new fields: anything else is a guess about what the
later slices need.

`Binding` gains `#[serde(default)] pub account_id: String`. Default-empty rather than
`Option`, matching how `workspace_id` was added (`paths.rs:154-155`) — a binding written
before this change reads back with an empty owner rather than failing the parse.

New functions in `cadred::paths`:

| function | behaviour |
|---|---|
| `accounts_dir`, `account_path` | paths, mirroring `binding_path` |
| `read_accounts` | every account, sorted by id; invalid files skipped with a log |
| `append_account` | one file, `0600`, creating `accounts/` |
| `read_active_account_id` / `write_active_account_id` | the `active-account.json` pointer |
| `migrate_user_config` | A6; a no-op when `accounts/` is already populated |
| `resolve_account` | A7/A8 |

`account_id_for(relay_url, user_id)` lives in `cadred::paths` beside the rest, which means
`crates/cadred` now links `sha2`. It did not before, and `read_bindings` cited that as one of
two reasons for not synthesising a missing binding id; the other — that a *wrong* binding id
advertises a second machine identity to the relay — stands on its own, and its comment is
updated to say so rather than leaving a reason that has stopped being true.

## 4. Resolution order

`resolve_account(config_dir, relay_url_override)`:

1. `migrate_user_config` first, so step 2 sees a migrated machine.
2. Accounts present?
   - a `relay_url_override` matching exactly one → that one; matching several → refuse (A8);
     matching none → not an error, the active account is used (A9).
   - no override → the active account; a pointer naming an account that is gone falls back to
     the single account if there is exactly one, and otherwise refuses.
3. No accounts and no `user.json` → today's `NOT_LOGGED_IN`, unchanged.

A machine with one account behaves exactly as it does today, override or not. That is the
regression bar for this slice, and `a_migrated_account_carries_every_field_user_json_held`
states it as a field-by-field comparison against what `read_user_config` answered rather than
as a shape assertion.

## 5. Known limits, stated rather than solved

- **Downgrade then log in.** `user.json` is written for compatibility but is only *read* when
  `accounts/` is empty. So an older binary logging in as B, while `accounts/` holds A, leaves the
  new binary resolving A. Reconciling on every read is the alternative and it is worse: it
  resurrects an account the user signed out of, every command. Recorded, not fixed.
- **No lock around resolution.** Two processes can migrate concurrently. The damaging outcome —
  migration stealing an active pointer a concurrent login just set — is closed by only writing the
  pointer when absent. What remains is duplicated harmless work.
- **An empty `Binding.accountId` means two things**: a binding written before this change, and a
  deliberate `--machine-only` enrolment. Nothing consumes the field yet, so the conflation costs
  nothing today; the slice that routes by account (#203 §B) is the one that has to separate them.
- **`run_login_key`'s new refusals are not unit-tested.** The function does real network I/O with no
  injection seam, unlike `run_device_login`. The refusal itself is tested at the `resolve_account`
  level; adding a seam to that verb is its own change.

## 6. Out of scope for this slice

`--account` as an explicit flag on the five verbs (A8 refuses ambiguity rather than
resolving it, so the flag is the follow-up that makes two accounts on one relay *usable* from
the CLI); per-account state roots (#203 §B); the checkout uniqueness constraint (§C); mirror
routing (§D); archive ownership (§E); sign-out (§F). Each is its own slice.

## 7. Tests

- `account_id_for` is stable, lower-case hex, 12 chars, and differs from `binding_id_for` on
  the same inputs.
- Two accounts on one relay coexist as two files; neither overwrites the other.
- An invalid `accounts/*.json` is skipped and the rest still load.
- `active-account.json` is not read as an account.
- `migrate_user_config`: migrates once, is a no-op the second time, leaves `user.json` in
  place, and does nothing when `accounts/` is already populated.
- `resolve_account`: single account no override; override matching one; override matching two
  refuses and names both; override matching none refuses and names what is signed in; a
  dangling active pointer with one account falls back, with two refuses; nothing signed in.
- `Binding` without `accountId` parses, with empty owner.
