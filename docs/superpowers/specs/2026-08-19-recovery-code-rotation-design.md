# Recovery code rotation

**Status:** design approved 2026-08-19.

A user who still holds a device but has lost their recovery code has no way back today. This adds
one: re-seal the existing USK under a freshly generated code. It also gives the code a file export,
on the first-login screen as well as the new one, because a code that exists only on screen is a
code people lose.

## 1. The distinction the whole design rests on

Rotating the **code** is a re-wrap of the same secret. Rotating the **key** is not, and is not in
scope.

`buildProvisioning` mints one keypair and sets `usk = recoverySecretKey`
(`packages/client/src/crypto/recovery.ts:30-33`). The public half is `User.recoveryPublicKey`; the
secret half is sealed under the code with argon2id + secretbox. Every archive epoch key is sealed
to that public half (`crates/cadre-archive/src/archiver.rs:661-686`), every device wrap carries the
secret half, and guardian Shamir shares split that same secret (`crypto/shamir.ts:43`).

So changing only the passphrase over the secret leaves all of it intact:

| artifact | effect of code rotation |
|---|---|
| `User.recoveryPublicKey` | unchanged |
| `ArchiveKeyWrap(recipient="owner")`, every epoch | unchanged, still opens |
| every other device's `UserRecoveryWrap` | unchanged, still valid |
| guardian `RecoveryShare` rows | unchanged, still reconstruct the same USK |
| `OrgRecoveryShare` | untouched — a separate keypair |
| **`User.recoveryCodeWrap`** | **replaced** |

This is exactly why `enrolment.ts:226-228` refuses to re-mint on a provisioned account ("that would
orphan every other device's wrap") and why this feature is nonetheless safe: it mints no key.

**What rotation therefore does not do.** It does not contain a leaked code. Anyone who already
opened the old wrap holds the USK, and the USK does not change, so they keep read access to every
archive for as long as those archives exist. Containment requires re-sealing every epoch key to a
new UPK plus re-issuing every device wrap and guardian share — a different, much larger feature.
The UI must say this before it acts, because a user who reaches for this button after a scare will
otherwise believe they have fixed something they have not.

## 2. Server: `PUT /auth/recovery/code-wrap`

Pairs with the `GET` already mounted on that path (`services/api/internal/server/recovery.go:99`).

```
PUT /auth/recovery/code-wrap
Authorization: Bearer <user token>
{ "recoveryCodeWrap": "<opaque JSON string>" }
→ 204  replaced
→ 400  malformed body / empty wrap
→ 404  this user has no recovery key to re-wrap
→ 401  anonymous or machine token
→ 501  deployment serves no writes
```

**Why a resource replace rather than `POST /auth/recovery/rotate-code`, and why not a new mode on
`provision`.** The dangerous mistake available to any rotation feature is writing a new
`recoveryPublicKey` alongside the new wrap, which silently orphans every archive wrap in existence.
Under this shape that mistake is *unrepresentable*: the resource is the code wrap, so the request
has no field that could carry a public key. Relaxing `provision` instead would keep
`recoveryPublicKey` and `deviceWraps` in the body and demote the rule to a comparison a future diff
can get wrong, inside the one transaction whose reasoning `recovery_writes.go:369-382` documents at
length. `PUT` is idiomatic here — `PUT /workspaces/{id}/archive-settings` is the same shape.

Implementation notes:

- `Session.ReplaceUserRecoveryCodeWrap(ctx, userID, wrap)` in `internal/recovery/writer.go`, beside
  `SetUserRecoveryKey`, which is the only other writer of this column.
- `UPDATE public."User" SET "recoveryCodeWrap" = $2 WHERE "id" = $1 AND "recoveryPublicKey" IS NOT
  NULL AND "recoveryCodeWrap" IS NOT NULL`. `RowsAffected() == 0` → `ErrNotFound` → 404. The
  predicate is the existing `userKeyProvisioned` constant (`internal/recovery/recovery.go:81`), so
  "provisioned" cannot come to mean two things.
- Guarding in the `WHERE` rather than by a preceding `SELECT` makes it one statement, so no lock is
  needed to keep it consistent and there is no read-then-write window. This is a deliberate
  difference from `provision`, which needs `FOR UPDATE` because it decides between insert and 409.
- Registered through the same `guarded()` wrapper and added to `writeRoutePatterns`, so the
  no-writer deployment answers 501 rather than 404 (`recovery.go:160-166`).
- No migration. The column-level `UPDATE` grant on `User."recoveryPublicKey"/"recoveryCodeWrap"`
  already exists for this write role (`internal/accounts/writer.go:21`).
- Body decoded with the existing strict `decodeBody` helper, so key-shadowing variants are rejected
  the way `decodebody_test.go:159-162` pins for `provision`.

**Idempotency.** Two concurrent rotations from two devices each write a valid wrap; the last commit
wins and the loser's code is dead. Both users saw a "save this code" screen, so one of them holds a
code that does not work. Accepted rather than serialised: the window is a single `UPDATE`, the loss
is recoverable by rotating again from either device, and a lock would not fix the real race (two
people writing down two codes) — only a lock plus a confirmation round trip would, which is not
worth it for an action one person takes on one machine.

## 3. Client: rotation

`rotateRecoveryCode` in `packages/client/src/relay/recovery-rotation.ts`, a new module rather than
more surface on `enrolment.ts`, which is already the sign-in state machine:

1. Read the USK from the in-memory `JoinedServer` (`server.usk ?? server.recoverySecretKey`, the
   same fallback `ArchivedSessionView.tsx:202` uses). Absent → refuse before any network call.
2. `generateRecoveryCode()`.
3. `sealWithRecoveryCode(usk, code)` → JSON string.
4. `PUT` it via `replaceRecoveryCodeWrap(relayUrl, identity, wrap, fetchImpl)` in
   `relay/recovery.ts`, beside `getRecoveryCodeWrap`, minting its bearer with the existing
   `bearer()` helper.
5. Return the code for display. Never persist it.

**Nothing in `JoinedServer` changes** — not `usk`, not `recoveryPublicKey`, not any device wrap. So
there is no store action, no `patchContext` mirror, no credential write, and no path by which a
failed rotation can corrupt a stored account. A failure leaves the old code working, which is the
correct failure.

**Ordering.** The `PUT` completes before the new code is shown. Showing first would produce the
mirror of the bug `SignInDialog.tsx:126-135` describes: a user saving a code the relay never
accepted.

## 4. Client: the file export

Same component both places, so the answer to "is the code saved anywhere?" stops being "no, and
there is no way to".

`saveRecoveryKit(text, suggestedName)` in `packages/client/src/platform/recovery-kit.ts`, branching
on target the way the rest of `src/platform/` does:

- **Web** — `Blob` + `URL.createObjectURL` + a synthetic `<a download>`, revoked after the click.
  No permission needed.
- **Tauri** — one narrow command, `save_recovery_kit(contents, suggested_name)`, in
  `src-tauri/src/recovery.rs`, which opens a native save dialog and writes the single file the user
  picks. Adds `tauri-plugin-dialog`.

**The fs capability is deliberately not widened.** `capabilities/default.json` scopes the webview to
`$APPCONFIG/themes` and says why: every other filesystem operation goes to the daemon, so a
compromised webview cannot reach the home directory (decisions doc 2026-08-08, D1). Granting
`$DOWNLOAD` would hand the webview blanket read *and* write there for every purpose. A single
command that writes one user-chosen file is the same shape as the `open_external_url` widening that
file already documents as "a real (small) widening, and it is the minimum".

**No auto-save, to `~/Downloads` or anywhere.** The code exists to survive the loss of every
device; a file on the device dies with the device, so on-device storage covers only the case this
feature's own button now covers, while `~/Downloads` is the most-scraped and most-frequently-synced
directory on a consumer machine. The export is therefore user-initiated and lands where the user
says. (The machine already stores the USK unencrypted — `store/credentials.ts:19-22` — so the local
marginal risk is small; the risk being avoided is off-machine propagation.)

File contents: the code, which relay and user it belongs to, the date, what it is for, and the
leaked-code caveat. Never the USK.

## 5. UI

**A fifth settings section, "Account"** (`SettingsModal.tsx:12`), with
`src/components/settings/AccountSettings.tsx`. Chosen over the `ServerMenu` dropdown because that
file already rejected per-row actions for putting a destructive item one keystroke from a row you
meant to select (`ServerMenu.tsx:33-36`), and over the Connection section because that section is
about reaching the daemon and relay, not about keys.

One row per joined server, each in exactly one of three states:

| state | shown |
|---|---|
| provisioned, USK held here | "Recovery code: configured" + **Regenerate recovery code** |
| provisioned, no USK here | "configured, but not on this device" + why, no button |
| never provisioned | "never set up" + "sign in again on this server to set one up" |

Status comes from `GET /auth/recovery/status` per server, plus the local `usk` presence — the
server cannot tell us whether *this* device holds the secret, and the local key cannot tell us
whether the account is provisioned. Both are needed.

**Regeneration is a consent step, then a code.** Consent first because nothing is written until it
is pressed, so the caveat is read while the old code is still alive; the pattern is
`RelayOnlySwitch.tsx:215-259`, whose comment argues for exactly this. The button is named
("Generate a new code"), not "OK". No typed confirmation: this destroys no data and is repeatable.

Copy names the destructive fact first and the useless-against-leaks fact prominently:

> This device will seal your existing recovery key under a new code.
> - Your old code stops working immediately.
> - Your other devices and guardians are unaffected — the key itself does not change.
> - The new code is shown once.
>
> ⚠ **This does not help if your old code leaked.** Because the underlying key is unchanged, anyone
> who already opened it keeps access to your archives. Use this when you have lost the code, not
> when it has been exposed.

Then `ShowRecoveryCode` (`signin/RecoveryStep.tsx:27`) is reused verbatim except for gaining a
**Save to file** button beside Copy — which is what puts the export on the first-login screen too.

## 6. Failure handling

| failure | behaviour |
|---|---|
| no USK on this device | no button; the row explains why. Not reachable as an error. |
| 404 from the `PUT` | "this account has no recovery key to replace" — real when another device revoked/never provisioned |
| network / 5xx | `relayFailure` string in the dialog; old code still works; retry is safe |
| user closes mid-flight | the in-flight guard `RecoverWithCode` already uses (`RecoveryStep.tsx:98-99`); a landed response must not display a code into a closed dialog |
| save dialog cancelled | no-op, no error; the code stays on screen |
| clipboard unavailable | existing `copyStatus` handling, unchanged |

## 7. Testing

- **Go** — table tests beside `recovery_writes_test.go`: replaces the wrap and leaves
  `recoveryPublicKey` byte-identical (the assertion that would catch the catastrophic bug); 404 for
  an un-provisioned user; 404 for a user with a pubkey but no wrap; 400 for empty and for shadowed
  keys; 401 anonymous; 401 machine token; 501 with no writer.
- **Client unit** — `rotateRecoveryCode` produces a wrap the *new* code opens and the old one does
  not (`openWithRecoveryCode` returning null); refuses with no USK and issues no request;
  `PUT` shape asserted with the `fakeFetch` pattern (`relay/recovery.test.ts:18-34`), including
  `Bearer` header and body; the store is untouched after a rotation.
- **Component** — the three row states render; consent gates the request (no fetch until the named
  button); the code is shown only after the request resolves; a rejected request shows the failure
  and no code.
- **Scenarios + screenshots** — `settings-account`, `settings-account-regenerate-consent`,
  `settings-account-regenerate-code`, `settings-account-no-usk`, so the warning copy is reviewable
  as rendered rather than as source.
- **e2e** — the virtual relay (`scenarios/virtual-relay.ts:107-150`) gains the `PUT` route so the
  flow is exercisable in a preview. **Not** an entry in `e2e/dialog-focus.spec.ts`: that table is
  about focus returning to whatever opened a *dialog*, and the consent step is rendered inline in
  the section rather than as one, so it has no opener to return focus to. The settings modal that
  contains it is already in that table.
- **Falsification** — each new test must be watched failing before the code that satisfies it
  lands. Specifically: break the `WHERE` guard and see the un-provisioned 404 test go red; return
  the code before awaiting the `PUT` and see the ordering test go red.

## 8. What the independent review changed, and what it did not

Codex (`gpt-5.6-sol`) reviewed the finished diff. Four findings were adopted, four were not; the
reasoning matters more than the count.

**Adopted.**

1. **The held USK is now checked against the account's `recoveryPublicKey` before anything is
   sealed** (`relay/recovery-rotation.ts`, `signingKeyMatchesPublicKey`). This was the most valuable
   finding. A device holding a stale or unrelated secret produced a wrap the new code opened
   perfectly — so every round-trip test passed — while the secret inside opened none of the
   account's archives, *and* the write replaced the good wrap on the way. Symptomless until someone
   needed to recover. The UI gained a fifth row state for it rather than a failed button.
2. **An ambiguous write is reconciled rather than assumed failed.** HTTP failure does not prove the
   row did not commit: it can commit and lose its 204 to a timeout. The old code path claimed "your
   old code still works", which is exactly the claim a user acts on. The client now compares the
   wrap it sent against what the account holds — conclusive, since the wrap carries a random salt
   and nonce — and shows the code if it landed.
3. **Two tests were named for more than they proved.** A `not.toContain(<a fake USK>)` assertion no
   parameter could ever violate, and a jsdom "downloads the kit" that cannot observe a download.
   The vacuous assertion is gone; the other is renamed to what it checks.

**Not adopted, with reasons.**

4. **"The route should prove possession of the existing recovery secret."** Correct, and a real
   gap: any valid user bearer can replace the wrap with any non-empty string, which destroys the
   code path for an account (device wraps and guardian shares still recover it). This is new
   surface that did not exist before rotation did. It is deliberately deferred rather than
   dismissed: the fix is a signature over the new wrap verified against the stored
   `recoveryPublicKey` — feasible precisely because the recovery key is a signing keypair — and
   that is a protocol change wanting its own change and its own review. Filed as follow-up.
   The client-side check in (1) closes the honest-client half of it today.
5. **"The relay should validate the wrap's structure."** Rejected on an existing invariant:
   `internal/recovery/recovery.go:26-37` states that every one of these blobs is client-side
   ciphertext the services cannot open and validate as `min(1)` and nothing more. Parsing it here
   would make the relay a party to a format it is documented not to know.
6. **"Concurrent rotations both report success."** True, and already on the record in §2. A lock
   does not fix the real race (two people writing down two codes), the loser recovers by rotating
   again, and (2)'s reconciliation now means a losing rotation compares wraps and reports honestly.
7. **"`#[tauri::command(async)]` schedules on the async executor, not a blocking pool."** Not
   adopted: this contradicts the specific claim, verified against `tauri-macros-2.6.2`, that the
   attribute maps a synchronous command to `sync_threadpool`. Recorded as a disagreement rather
   than silently dropped — if the macro's behaviour is ever confirmed otherwise, the deadlock note
   in `src-tauri/src/recovery.rs` is where to start.

One further finding — that closing the settings modal mid-request discards a code whose write
landed — is real but much smaller than it was ranked: the user still holds the USK, so pressing the
button again mints another code. Left as is.

## 9. Out of scope

Key rotation (leak containment), provisioning recovery from settings, unlocking a no-USK device
from settings, re-sealing guardian shares (unnecessary — same secret), and any auto-save.
