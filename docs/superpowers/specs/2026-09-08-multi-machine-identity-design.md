# Multi-machine identity: one account, many machines

**Status:** design agreed 2026-09-08. First implementation slice (§8) in the same PR as this
document; the rest is sequenced in §10.

One user runs CADRE on several machines. Today the second machine ends up with a *different*
cryptographic standing than the first, silently, and the system has no consented way to hand the
user's root key to a new machine. This document specifies how a machine joins an account, what the
relay is trusted for, and what happens on password change, password reset, and device loss.

It is written against a live defect, so §1 is the evidence and §2 is what the root actually
protects. Both matter more than the mechanism: the mechanism is small once those two are settled,
and both were initially got wrong from reading the code alone.

## 1. The live defect

Observed on the shared dev relay on 2026-09-08 for one real account (`r1b`), and reproduced in the
shape of a second account on the same relay, so it is systemic rather than one user's bad luck.

**It is not two recovery roots.** Two roots for one relay user is structurally impossible:
`recoveryPublicKey` is a single column on `User`, `SetUserRecoveryKey`
(`services/api/internal/recovery/writer.go:230-239`) is its only writer, provisioning is its only
caller, and provisioning is once-only behind a `FOR UPDATE` check — fenced by `TestProvisionIsOnceOnly`
and `TestTwoConcurrentProvisionsCannotBothSeeAnUnprovisionedAccount`.

**What is actually duplicated is device identities, of which only one is complete.**

| device | created | holds a `UserRecoveryWrap`? |
|---|---|---|
| first PC | 2026-08-19 | yes |
| second device | 2026-08-29 | no |
| second PC (macOS) | 2026-09-07 | no |

Three live devices, one wrap. All three hold live `KeyGrant`s (900-1200 session grants each), so all
three authenticate and attach to sessions normally — which is exactly why it looks like two working
identities. Only the oldest holds the root. A second account on the same relay shows 2 devices / 1
wrap, the same shape.

### 1.1 Root cause: the wrap-consumption half of enrolment was never wired

The intended flow is that an existing device seals the root to the new device's key and the new
device fetches and opens it. The **write** half works. The **read** half is dead code:

- `getRecoveryWrap` (`packages/client/src/relay/recovery.ts:44`) — no production callers
- `openUskFromDeviceWrap` (`packages/client/src/crypto/recovery.ts:68`) — no production callers
- the relay serves `GET /auth/recovery/wrap/{deviceId}`
  (`services/api/internal/server/recovery.go:100`) and nothing ever asks

So `enrolDevice` reaches `provisioned && !usk` and returns `needs-recovery-code`
(`packages/client/src/relay/enrolment.ts:231-233`) **even when a valid wrap is sitting on the relay
for that exact device**. A second break stacks on top: `fulfilMissingWraps` only runs when a device
that already holds the root signs in (it returns early at `enrolment.ts:123` without one), and
nothing polls — so in practice the new device has no wrap to read anyway.

Net effect today: **the recovery code is the only way to put an identity on a second machine.**
Dismiss that dialog once and the account owns a permanent half-identity — able to drive sessions,
unable to open archives, unable to heal any other device.

### 1.2 Second defect: identity is keyed on the relay URL

`deriveServerId` keys a membership on `relayUrl + userId`, so one relay account reached at two URLs
becomes two local accounts. Observed on the affected machine: two account files with the *same*
`userId` and the *same* `recoveryPublicKey`, one for `http://localhost:3000` and one for
`http://localhost:8880` (a vite dev port and the gateway in front of the same services), the second
with `"usk": null`. A URL difference alone manufactures a duplicate identity.

### 1.3 Third defect: archiving can produce write-only ciphertext

`post_key_wraps` (`crates/cadre-archive/src/archiver.rs:666-686`) seals `K_s` to the owner recovery
key `if let Some(...)` and to the org recovery key `if let Some(...)`. With neither present it posts
**zero wraps and returns `Ok(())`**. Chunks upload, the manifest looks healthy, and nothing can ever
open them.

Not hypothetical: two users on the dev relay have `recoveryPublicKey` NULL, and `recoveryMode` is
`none` on every workspace, so there is no org key either. This is the one defect fixed in this PR
(§8), because it is also the guard that makes the deferral in §7 honest.

## 2. What the root actually protects

Verified on a live machine rather than inferred: `~/.cadre/cadre.db` begins `SQLite format 3` (plain,
not SQLCipher) and `~/.cadre/transcripts/claude/*.jsonl` begins `{"type":"queue-operation` — both
plaintext on the machine's own disk.

Encryption exists for **relay transport and server-side archives**, not for local storage. The local
GUI reaches its own daemon over local IPC. So:

| what | needs the root (USK)? |
|---|---|
| that machine's own session history | **no** — plaintext on its own disk |
| live or relayed sessions from another machine | **no** — needs a `KeyGrant`, sealed per *device* |
| server-side archives (`ArchiveKeyWrap`) | **yes** |

That is the whole list. The root gates exactly one thing. It is why a device with no root still
attaches to live sessions: grants are per-device and independent of the root.

Consequences used throughout this document:

- Losing the root loses **no** data that still exists on a machine you hold.
- Re-login on a machine that has the data returns all of that machine's history, with no key
  material involved at any step.
- If **any** device still holds the old root, it can open the `ArchiveKeyWrap`s and re-seal them to a
  new root — so "forgot the password, one device left" is fully recoverable, archives included.
- True loss requires no device with the root **and** the plaintext gone from every machine held.

## 3. Identity model: the trust anchor and device certificates

**The root is unchanged.** The user's root remains the existing recovery keypair — `USK`
(= `recoverySecretKey`) and `UPK` (= `recoveryPublicKey`). It is minted once, is immutable, and
nothing in this design rotates it. That is what keeps every `ArchiveKeyWrap`, `UserRecoveryWrap` and
`RecoveryShare` valid across everything below.

**New object — the device certificate.** A device key means nothing until the root has signed it:

```
DeviceCert = { userId, deviceId, devicePublicKey, issuedAt, upk }   // canonical JSON
certSig    = ed25519_sign(USK, DeviceCert)
```

Stored beside the device row; `/auth/devices` gains `cert` and `certSig`. The relay stores and serves
them and **cannot mint one**, having no USK.

**Who verifies, and against what:**

- **Daemons pin the UPK.** The binding file gains `ownerRecoveryPublicKey`, written at enrolment.
  `refresh_grantees` (`crates/cadre-forwarder/src/forwarder.rs:1494-1516`) currently polls
  `GET /machines/{id}/owner` and seals grants to whatever `devices[]` the relay returns. It must
  instead seal only to owner devices whose cert verifies under the **pinned** UPK. An uncertified
  device is skipped and logged, exactly like the existing low-order-key skip in
  `crates/cadre-forwarder/src/grants.rs:101-112`.
- **Devices pin the UPK too.** `JoinedServer` already carries `recoveryPublicKey`.

This is the line that closes the relay hole: a relay-injected device row receives no grant, and a
post-reset identity carrying a new UPK receives no grant either, with no extra code.

**Out of scope, stated:** sharee devices belonging to *other* users remain relay-asserted. Certifying
another user's devices requires their UPK to be trustworthy, which is a key-directory problem, not
this one. It stays the documented residual relay-trust surface.

## 4. Two modes: which passphrase wraps the root

The mode changes **how the root is wrapped**, never the root itself. That is the whole reason it is
cheap.

| | Normal (default) | Secure (opt-in) |
|---|---|---|
| root wrapped under | `argon2id(password)` | `argon2id(recovery code)` |
| recovery code | none required | required, shown once |
| adding a machine | sign in, derive the root, done | §5 approval handshake |
| daemon UPK pinning | off | on |
| lost all devices | remember the password | recovery code / guardians / org |

`recoveryPublicKey` never changes across a mode switch, so archives, key grants and guardian shares
are untouched and the archive epoch invariant is never in play. Upgrade = mint a code, add the code
wrap, drop the password wrap, enable approval and pinning. Downgrade = re-add the password wrap.

### 4.1 What normal mode actually guarantees

Not "no protection" — a weaker but real one, and the distinction should be stated in the UI rather
than glossed:

- honest-but-curious relay, stolen database, stolen backups: **still cannot read.** The root is
  wrapped under a key the relay never receives.
- offline dictionary attack against a stolen database: **exposed if the password is weak.** A random
  recovery code is not crackable; a password is.
- an actively malicious relay serving a doctored client: **exposed.** It can exfiltrate the derived
  key.

Because the third case is out of scope for the tier by definition, normal mode needs **no change to
the login wire format** — keep sending the password exactly as today. A relay that logs passwords is
already an active attacker. Splitting the KDF into separate auth and root secrets would buy
resistance to one, and is deliberately *not* in this design: it migrates `POST /auth/login` and blurs
the line between the tiers.

### 4.2 Schema: `UserRootWrap`, replacing the single column

`User.recoveryCodeWrap` is a single column, so an account can hold either a password wrap or a code
wrap but not both. That forces a false choice, and it makes a mode switch a swap rather than an
addition. Promote it:

```
UserRootWrap(userId, kind, wrap, createdAt)   PRIMARY KEY (userId, kind)
kind ∈ { "password", "code" }
```

`recoveryPublicKey` stays exactly where it is. Multiple independent wraps of one unchanged root, added
and removed freely, none of them ever touching an `ArchiveKeyWrap`. `recoveryCodeWrap` is migrated to
`kind = "code"` and retained as a read-through for one release.

Each wrap already carries its own argon2id salt (`RecoveryCodeWrap`), so opening is self-contained:
try, and fail. Staleness needs no bookkeeping — see §6.

## 5. Secure-mode approval handshake

**First, the silent path is deleted.** `fulfilMissingWraps` (`enrolment.ts:115-148`) currently seals
the root to *every* live device the relay lists as missing a wrap, with no consent. That is the actual
hole: a relay that injects a device row receives the root the next time a root-holder signs in. It is
harmless today only because the read half is dead — wire §1.1 naively and it becomes a live
auto-escrow to the relay. So approval **replaces** the backfill rather than sitting beside it.

`fulfilMissingWraps` dies in both modes: normal mode does not need it (the device derives the root
from the password), and secure mode replaces it with consent.

Flow, `D2` = joining machine, `D1` = a machine that holds the root:

1. `D2` signs in, registers its device key, and finds `provisioned && !usk && no wrap for me` —
   today's dead end.
2. `D2` posts a join request and displays a six-digit code derived from **its own** device public key:
   `SAS = SHA256("cadre-device-sas" ‖ userId ‖ D2.devicePublicKey)`, first 20 bits, rendered decimal.
3. `D1` shows the pending request — name, kind, requested-at — and the SAS **it computed itself from
   the key it is about to seal to**.
4. The user reads the code off `D2` and compares. Match, then approve.
5. `D1` seals `USK → D2.devicePublicKey` and posts it to the existing `POST /auth/recovery/wrap`,
   plus the §3 `DeviceCert`.
6. `D2` fetches `GET /auth/recovery/wrap/{deviceId}` and opens it with `openUskFromDeviceWrap` — both
   already written, both currently uncalled — and completes.

**The SAS is the entire security argument**, and it must be computed independently at both ends from
the device public key. A hostile relay can fabricate a convincing request, but it cannot make its own
key's fingerprint match the digits printed on the machine in front of the user. Approving the digits
*is* approving that key: if the relay swaps the key afterwards, `D1` sealed to the key it hashed, so
the swap yields nothing.

The new server surface is only pending-request bookkeeping, which is routing metadata the relay may
hold — an approval is a root-sealed wrap plus a root-signed cert, and the relay can forge neither. An
offline `D1` simply means the request waits.

Cost, stated plainly: in secure mode, adding a machine requires either another machine or the recovery
code. That is the trade that makes "the relay cannot enrol itself" true.

## 6. Password change and password reset

### 6.1 Change — always safe

A device changing the password knows the current one, so it can open the old wrap, derive the root,
and re-seal under the new password. It never needs to hold the root locally, and this case cannot
fail.

Only the write ordering is dangerous: password committed, re-wrap not, leaves login working and the
root unreachable from the password. So it is **one atomic request**:

```
POST /auth/password  { currentPassword, newPassword, rootWrap }
```

The server verifies `currentPassword` and writes the password hash and the `UserRootWrap` row in the
same transaction — both or neither. That also removes the concurrent-change race (two devices
changing at once, the winner's hash paired with the loser's wrap) with no locking.

Nothing else in the system depends on the password: device keypairs are random per device, and grants
are sealed to device keys. **Archives are never re-encrypted.** The three layers are independent —

```
chunk             sealed under K_s                   depends on K_s only
ArchiveKeyWrap    box(K_s -> UPK)                    depends on the root
UserRootWrap      USK sealed under argon2id(pass)    depends on the password
```

— so a password change re-seals the bottom layer alone. This is the same argument
`ReplaceUserRecoveryCodeWrap` already makes for itself (`writer.go:241-254`).

Cost of each operation, which is the useful way to hold this:

| operation | re-encrypts | needs |
|---|---|---|
| password change | one row | old + new password |
| recovery code rotation (shipped) | one row | the root |
| mode switch | one row | the root |
| root (UPK) rotation | every `ArchiveKeyWrap`; **no chunks** | the old root |
| root lost | everything, by re-upload from local plaintext | a machine with the data |

Even root rotation never touches chunks, so the deferred Phase 6 rotation work is `O(epochs)`, not
`O(bytes)`.

### 6.2 Reset — restores login, never key material

An email reset proves control of a mailbox, which is not knowledge of the old password, so nobody in
the reset flow can open the wrap. The reset therefore **must not touch key material at all**: it
writes the password hash and leaves the existing `UserRootWrap` rows in place.

That rule is load-bearing in both directions. Deleting the stale wrap would destroy the last chance
for a user who later remembers the old password, in a flow that never held the root to begin with.
Cryptographic state changes only when someone who actually holds the root writes it.

Three outcomes:

- **A device still holds the root** (including a signed-out one — `cadre logout` deliberately keeps
  `usk` and the device keypair, `crates/cadre-cli/src/verbs/logout_verb.rs:67`). The wrap is now
  stale, which is free to detect: auth succeeds but `argon2id(newPassword)` will not open it. The
  device prompts for the new password, re-seals the root it already holds, and writes the new wrap.
  Full recovery, no data touched.
- **Guardians or an org key are configured.** Guardians reconstruct the root (Shamir, already built).
  Org recovery is stronger and subtly different: the org key is a recipient on `ArchiveKeyWrap`
  directly, so admins open the **archives** without the root at all.
- **Neither.** The root is gone; see §7.

Because the relay knows which of these hold, the reset screen can be specific instead of generic —
"you have 2 signed-in devices; open CADRE on one of them afterwards to restore your archived history"
versus "you have no signed-in devices and no recovery contacts; resetting will permanently lose
archived history". The system has the facts, and a vague warning wastes them.

**Stale-wrap detection and self-heal** is therefore a rule in its own right, not just part of reset:
whenever auth succeeds and no `UserRootWrap` opens, any device that still holds `usk` locally re-seals
it silently.

## 7. Recovery ladder, and what is deferred

1. **Password wrap** (normal mode) — a root copy recoverable from memory. New here.
2. **Recovery code** — built and shipped, including rotation from a root-holding device without the
   old code (`RegenerateRecoveryCode.tsx`, `PUT /auth/recovery/code-wrap`).
3. **Guardian shares** — built (`crates/cadre-crypto/src/shamir.rs`), zero rows in use. Needs GUI
   surfacing, not crypto.
4. **Org threshold** — built (`OrgRecoveryShare`, `Workspace.orgRecoveryPublicKey`, `recoveryMode`),
   `none` on every workspace today.
5. **No copy survives** — **deferred to #649**, which merges this with the account-reset path because
   the two cannot be resolved independently.

The deferral is safe *today* and only today: archiving is off at two levels (every workspace has
`archiveEnabled = false`, `SessionArchive` and `ArchiveKeyWrap` are both 0, and the relay reports
`archive=unconfigured`), and by §2 the root gates only archives. It stops being safe the moment
archiving is enabled, which is why #649 is recorded as **blocking** that switch and why §8 lands now.

## 8. The durability precondition

> **Every archived chunk's epoch must have at least one key wrap whose recipient is durably
> recoverable.**

The complement of the archive epoch invariant (`crates/cadre-archive/src/lib.rs:5-23`). Today the
system's answer to "I cannot make this data recoverable" is to store it anyway (§1.3), and the trap is
that `recoveryPublicKey` outlives the secret: the relay keeps the public half forever, so an account
whose root is lost still looks archivable and would silently produce unopenable ciphertext from the
first chunk.

Two enforcement points, because they fail differently:

1. **Refuse to post an epoch with zero wraps.** `post_key_wraps` returns an error instead of
   `Ok(())`. Small, self-contained, and it converts silent permanent loss into a loud failure.
   **This is the slice implemented in this PR.**
2. **Refuse to enable archiving** for an account with no durable root copy — any of: a confirmed
   recovery code, a password wrap, guardians, or an org key. Follows in the slice that introduces
   modes, since "durable copy" is only well defined once `UserRootWrap` exists.

## 9. Archive confidentiality stays unconditional

There is no encrypted-versus-plain archive switch today and this design does not add one. What exists
is `archiveEnabled` (on/off), `archiveRetentionDays`, and `recoveryMode`
(`none | guardians | org-key`) — the last governing *who can recover*, not *whether it is encrypted*
(`packages/protocol/src/relay.ts:1368-1383`). Encryption is unconditional:
`archiver.rs:848` seals every delta with no bypass.

A plain-archive mode would dissolve the root-loss problem, but it is a far larger hole than a
password-wrapped root — a stolen database or an honest-but-curious operator reads everything — and it
doubles the read path in `packages/client/src/crypto/archive-reader.ts` permanently, since there is no
Rust in a browser tab. `recoveryMode: "org-key"` already delivers what a plain archive is really
asked for (an admin who can always recover) at zero crypto cost, because `post_key_wraps` already
seals to the org key when present.

Recommendation: no plain mode; default org workspaces to `org-key` rather than `none`. Should a plain
mode ever be wanted, it belongs as a `recoveryMode` value so one field governs archive
confidentiality and the UI cannot present two contradictory switches.

## 10. Slices

1. **The durability precondition, enforcement point 1** — this PR. Rust-only, no protocol change.
2. **`UserRootWrap` + normal mode** — schema, `POST /auth/password`, stale-wrap detect-and-heal,
   migration of existing accounts to normal mode on next sign-in by a root-holder, and enforcement
   point 2.
3. **Device certificates + UPK pinning** — protocol, relay storage, `refresh_grantees` verification.
4. **The approval handshake** — SAS, deletion of `fulfilMissingWraps`, wiring `getRecoveryWrap` /
   `openUskFromDeviceWrap`, and the flip from warning to refusing. **Not before slice 3**: wiring
   the read half without the approval gate converts today's dead code into a live auto-escrow.
5. **Relay-URL identity collapse** (§1.2) — one account reached at two addresses becomes one row.

Slice ordering is a security constraint, not a preference: 4 must not precede 3.

### 10.1 What slice 4 settled that this document had left open

Three things were decided while building it, and each is a change to what is written above.

**No pending-request table.** §5 assumed the relay would grow one. It does not need to: a device
that has registered its key and holds no wrap **is** the request, and the relay already reports
exactly that set as `devicesMissingWrap`. A second piece of server state saying the same thing
would only give the two a way to disagree. The cost is that the approver's list cannot show
"requested at 14:32"; the benefit is that it cannot show a request for a device that does not
exist. Slice 4 therefore needed **no relay change at all** — `PUT /auth/devices/{id}/cert` and
`POST /auth/recovery/wrap` are both gated on *ownership* rather than self, which is what an
approver acting on another of its user's devices requires.

**Refusal is gated on the pin, not on a certified peer.** §3's warn-before-refuse migration left
the trigger unstated, and the obvious reading — refuse once some device on the account is certified
— is *defeatable by omission*: that condition is computed from the relay's own directory answer, so
a relay that wants uncertified keys admitted leaves the certified rows out, and the condition never
binds on the one party it exists to bind. An independent review found this. The trigger is
`Binding.ownerRecoveryPublicKey` instead: written locally when an operator enrols the machine, so
the relay has no say in whether it exists, and it is the right signal by construction because the
field arrived *with* certificates. The migration is consequently **per machine** rather than per
account — existing machines stay permissive until re-enrolled, new ones are strict from their first
connection — and no operator has to know to turn anything on. `devices: None` and `devices: []` are
refused on a pinned machine for the same reason: both take `devices_of`'s legacy single-key
fallback, so either would otherwise be a one-field bypass of the whole mechanism.

**Skipping recovery now costs something, and is told so.** A device that takes *Continue without
recovery* holds no root, so it can never self-certify and can only be admitted by approval. Before
the flip that cost only recovery; now it costs session data on any account whose machines are
pinned. The sentence beside the button says so, because the alternative is a machine whose sign-in
plainly succeeded and whose sessions quietly never arrive.

**Still open after slice 4:** sharee devices are not certificate-checked. Only the *owner's*
directory answer is filtered, because certifying a sharee's device needs that sharee's root and the
daemon has no enrolment-time moment at which to pin their UPK. The same relay-inserted-device
attack therefore remains available against shared sessions, and closing it is its own design
question rather than an oversight here.

### 10.2 What slice 5 settled

§1.2 said "key membership on the relay's own identity rather than the URL used to reach it". That
turned out to be the expensive way to state the goal, and not the way it was built.

**`deriveServerId` is unchanged and no `serverId` moves.** A relay-issued identity is the answer
that would make `sameAccount` *proof* rather than a judgement, and it costs a relay change plus a
migration of every stored `serverId` — which keys per-server contexts, pinned workspaces, the
`lastContextId` a boot restores, and transcript pools. The defect does not require it: what the user
suffers is a duplicate row, and a duplicate row can be folded without renaming anything. The
survivor keeps its stored id, so everything filed under it carries over untouched, and the dropped
row's pins and restored context are remapped onto it.

**Two halves, both needed.** `addServer` matching the same account at another address stops a *new*
duplicate; a one-shot collapse folds an existing pair. Neither alone is enough — without the first
the collapse would keep undoing a duplicate that keeps being rewritten, and without the second a
machine that already has the pair would keep it forever, because signing in on either address
updates one row and leaves the other beside it.

**The collapse has to run twice.** `loadSettings` is not where the desktop's server list comes from:
`resolveCredentials` reads `~/.cadre` and `createSessionStore`'s `servers` option overrides the
settings copy wholesale. Collapsing only in `loadSettings` fixed the browser path and left the
packaged app re-materialising the duplicate every launch, because the machine store keys accounts on
`(relayUrl, userId)` too. Both calls are kept rather than one moved, because `loadSettings`' copy is
also the migration *source* that seeds `~/.cadre` on first run.

**A merge may not blank what it cannot replace.** The cross-URL match opened a path where a sign-in
that reached the recovery-code prompt and was dismissed arrived with no root and overwrote a working
one. An absent incoming root or refresh token now leaves the stored one alone — the root guarded on
the recovery keys agreeing, because when they differ the stored root is the stale one
`dropAStaleInheritedRoot` discarded upstream.

**What `sameAccount` is not.** It is `userId` plus a non-empty matching `recoveryPublicKey`, and it
is a judgement, not a proof: a relay that already knows an account's `userId` and public root can
answer with both and be treated as that account by a client whose user signed in to it. What that
buys is local — pins, a restored context, a transcript pool — and no key material in either
direction, since nothing is read out of the other row and the merge can no longer destroy a root.
That is the same trust decision `findExistingIdentity` already made across URLs; slice 5 widens its
consequence from one sign-in to a persistent row, and states the reasoning in one place for both.

## 11. Remediation for the affected account

Available now, no code changes: **Account Settings -> Regenerate Recovery Code** on the machine that
still holds the root. Rotation re-seals the *same* root under a *new* code and needs only the root,
not the old code. That code then heals the other machines through the existing
`needs-recovery-code` prompt, which does call `fulfilMissingWraps` and back-fills the remaining
device.

After slice 2 the same account is fixed without any code at all: enabling normal mode on the
root-holding machine prompts for the password, seals the root it already holds, and every other
machine derives the same root at sign-in.

Nothing is at stake in the meantime — that account has zero archives, so its root currently protects
no data. That is also the deadline: this is free to fix now and stops being free the day archiving is
switched on.

## 12. Testing

- **§8, this PR:** an epoch with neither an owner nor an org recovery key must fail rather than upload.
  The test has to fail before the change — the current code returns `Ok(())` on exactly that input.
- **§4/§6:** a password change must leave `recoveryPublicKey` and every `ArchiveKeyWrap` byte-identical;
  a stale wrap must be detected and healed by a root-holding device; a reset must not delete any
  `UserRootWrap`.
- **§3/§5:** a device whose cert does not verify under the pinned UPK must receive no grant; a SAS
  computed by the approver must equal the one displayed by the joiner; an approval must produce
  exactly one wrap and one cert.
- **§1.1 regression:** a device that has a wrap on the relay must complete enrolment rather than
  returning `needs-recovery-code`.
