# Relay-held keys in trusted workspaces (issue #980)

Date: 2026-10-26. Status: approved for implementation by the issue (owner, 2026-10-26); this note
fills in the parts the issue leaves open. DESIGN.md §10 is the policy this implements.

## Problem

Every workspace is `trustMode: "trusted"` (migration 00021), so the relay operator is trusted with
session contents by policy. The E2E key distribution still runs as though it were not: a scope key
reaches a reader only if the machine's daemon sealed a box to that reader's device. Every daemon-side
gap — a device whose certificate does not chain to a pinned root (#924), a device enrolled while the
daemon was disconnected, a member whose share announcement was dropped — leaves an *authorized*
reader holding nothing, with `GET /machines/{id}/keys` answering `[]`.

## Shape

The relay becomes one more grantee of every machine in a trusted workspace. It can then **serve**
(re-seal) a key to any caller its own authorization admits, so a grant can always be served or
repaired. The `KeyGrant` wire format is unchanged.

### 1. The relay grant key

- `cadre-relay` reads an ed25519 key from `CADRE_RELAY_GRANT_KEY` or `CADRE_RELAY_GRANT_KEY_FILE`
  (base64 of a 32-byte seed or a 64-byte tweetnacl secret key). **Unset means the feature is off**:
  the relay advertises no grantee and serves nothing it did not store. A relay never generates one,
  because an ephemeral key would make every stored relay grant unopenable after a restart.
- Every node of a multi-node relay is configured with the same key.
- The grantee identity is the reserved user id `cadre:relay` (a cuid never contains `:`, so no account
  can hold it) and the device id `relay:<first 16 hex of sha256(publicKey)>`. Because `granteeDeviceId`
  is part of `KeyGrant`'s primary key, a key rotation writes new rows beside the old.

### 2. Who the daemon seals to the relay for

- `GET /machines/{id}/owner` (owner-or-self-machine only, unchanged) gains an optional
  `relayGrantee: { userId, deviceId, publicKey, workspaceId }`. The relay sends it only when it holds a
  grant key **and** the machine's workspace is `trusted`. A machine with no workspace gets none.
- The forwarder is told its binding's workspace (`RelayForwarderOptions::workspace_id`, from
  `Binding::workspace_id`). It seals to the relay grantee only when `relayGrantee.workspaceId` equals
  that workspace id, so a relay cannot attach a machine to a workspace it was not enrolled in. A
  binding with no workspace id never seals to the relay.
- The relay grantee is a third kind of entry in `Grantees`, beside the owner and the sharees. It takes
  **no role** on the daemon (it never drives anything; it only holds keys), a share snapshot never
  drops it, and #924's certificate check does not apply (there is no account root). It receives every
  machine and session key, including the keys `cut_off` rotates after a revocation.
- An answer without `relayGrantee` (feature off, or an older relay) removes the relay grantee, and the
  daemon then rotates its keys as it would for a revoked sharee.

### 3. Serving

`GET /machines/{id}/keys` keeps its admission rule exactly: a user principal with
`CanRead(EffectiveRole(...))`, otherwise a concealed 401. After admission:

1. The caller's own stored rows, as today.
2. For each `(scope, sessionId, keyId)` row the relay holds under its *current* grantee device id,
   for a machine whose workspace is still `trusted`: the relay opens the box (the sender is the
   machine's own ed25519 key, `Machine.publicKey` — never the row's `senderPublicKey`) and re-seals the
   key to the caller's live devices, **skipping a device that already has a stored row for that
   triple**. The device is the token's `did` when it has one, otherwise every live device of the
   caller. Re-sealed rows carry `senderPublicKey` = the relay grant public key and are **not stored**,
   so access is re-decided on every request.

Result rows are ordered by `keyId` ascending, which clients depend on.

`POST /machines/{id}/key-grants` already refuses a grant for anyone but the caller, so no user can
write a row for `cadre:relay`; a test pins that, and a row stored for `cadre:relay` is never returned
to a user.

### 4. Clients

`GET /machines/{id}/relay-key` (same admission as `/keys`) answers `{ publicKey }` when the machine's
keys may be relay-sealed, 404 otherwise. The TS (`@cadre/transport`) and Rust (`cadre-forwarder`'s
relay transport) clients fetch it beside the grants. A grant whose `senderPublicKey` equals it is
accepted even though it is not the pinned machine key. It is never trust-on-first-use pinned as the
machine key, and it does not raise the "machine key changed" warning. A grant from any other unpinned
sender is refused exactly as today.

### 5. What is not relaxed

- **Relay authorization.** It is now the only thing between members, and every path above goes
  through the existing `/keys` admission. Required tests: a non-member (and a caller with a `denied`
  override) gets a concealed 401 and no re-sealed key; a member whose access is revoked gets a 401
  from then on; after the daemon's revocation rotation, the relay serves the new key only to remaining
  readers. Keys a revoked member already held stay valid until that rotation, exactly as they do today.
- **The machine-key pin, for daemon-sealed grants.** The relay key is an additional accepted sender,
  not a replacement for the pin.

### 6. Key-custody UI

Every workspace is trusted, so the per-user custody UI no longer protects anything a user can reach:
the Secure-tier setting, the recovery kit/code at sign-in, and the device-key warnings are retired
(removed from the GUI, along with their scenarios and i18n strings). The account root keeps being
provisioned silently wherever something still verifies against it (device certificates, archive
wraps). Private mode (#981) brings back whatever it needs, and adds downgrade pinning so that a
private-workspace machine or client never seals to, or accepts from, a relay key.

### 7. Known limits (from the PR 1 review)

- **Withdrawal is observed through `/owner`, and `/owner` conceals an owner with no live device.**
  If the owner revokes their last device and the relay key is then withdrawn, every owner lookup
  answers 401, the daemon keeps its last relay grantee, and new keys go on being sealed to the
  retired relay key until the owner signs in again. This is the same pull-only staleness
  `readOwner` already documents for the owner's own devices. **Closed in PR 2:** when `/owner` fails,
  the daemon reads `GET /machines/{id}/relay-key` (which admits the machine itself). It withdraws the
  relay grantee only on the explicit `{"held": false}`, and treats a `held` answer naming another key
  as a replacement (rotate). A transport error, a 5xx or a bare 404 changes nothing.
- **`/relay-key` is tri-state for clients**: `held` (accept that sender), `absent` (`held:false`, or a
  404 from a relay too old for the route), `unknown` (anything else). On `unknown` a client refuses
  to trust-on-first-use pin, so it can never pin the relay's key as the machine's. Each grant batch
  is judged against the answer fetched after it, and only the newest fetch updates the shared value.
- **A malicious relay** can name any key as its relay key and so install a key of its choosing for a
  client of a trusted workspace. That is the trusted-mode policy, not a bypass; private mode (#981)
  must never accept a relay key.
- **Replacing the relay key rotates every scope key** (as withdrawal does), because replacement is
  how a compromised key is retired.
- **Republication and rotation are serialised** on the forwarder's sealing lock, so a stale key can
  no longer overwrite a rotation's fresh grant. This race predates #980 (sharee revocation hit it
  too); there is no deterministic interleaving test for it.

## Delivery

1. Relay grant key, `relayGrantee` on `/owner`, and the daemon sealing to it (forwarder workspace
   wiring). Additive: a relay with no key configured behaves as before.
2. Relay serving (`/keys` re-seal, `/relay-key`) and client acceptance (TS + Rust).
3. Retire the key-custody UI.

## Addendum (2026-10-27): archive keys

Owner decision of 2026-10-26 on #980: **in a trusted workspace, archive keys are sealed to the relay
grantee too**, so an authorised reader of an archive can be served its key the way a live reader is
served a scope key, and #649 shrinks for archives. Untrusted workspaces, and a relay without
`CADRE_RELAY_GRANT_KEY`, are unchanged. The sections above do not cover archives; this is what they
leave open.

### A. Where the relay's copy lives

An archive's key for one epoch is the session key `K_s` at that epoch (crate docs of `cadre-archive`).
The forwarder already seals `K_s` to the relay grantee as a `KeyGrant`, but a `KeyGrant` row belongs
to the *machine*: deleting the machine deletes it (`org/quotas.go`), and an archive is meant to
outlive the machine that wrote it. So the relay's copy is an **`ArchiveKeyWrap` with recipient
`relay`**, beside the `owner` and `org` wraps: one row per `(archive, keyId)`, created, rotated, kept
and deleted with the archive (retention sweep, cascade). `ArchiveKeyWrapRecipientSchema` gains
`relay`; `recipient` is already free text in Postgres, so there is no migration.

### B. Sealing (daemon)

- The archiver seals `K_s` to the relay grantee **the forwarder accepted** (§2: offered on `/owner`,
  for the workspace the binding was enrolled into), and only when that workspace is also the
  archive's. It never takes a relay key from `ArchiveInfo` or any other relay answer, for #881's
  reason: the archiver seals only to keys the machine holds on its own authority.
- At every epoch the archiver establishes: a fresh archive, a resumed one, and each rotation.
- The box is sealed with a one-off sender key, as the owner and org wraps are.
- **Best effort, and not a recovery key.** A relay wrap does not count toward the durability
  precondition (an owner or org wrap must still land, or the archiver refuses to store ciphertext),
  and a relay wrap that cannot be posted is logged and skipped rather than failing the archive. The
  relay is an extra way to serve a key, never the only way to recover one.

### C. Deposit (relay)

`POST /archives/{id}/keywraps` with `recipient: "relay"` passes `findArchive` (#1490's machine gate)
and then needs all of:

1. the relay holds a grant key, and the archive's workspace is `trusted` — otherwise **403**, and
   nothing is stored;
2. the caller is the archive's **owner** (the user the daemon authenticates as). A workspace manager
   may deposit an `org` wrap but not a `relay` one: a relay wrap is served to every reader, so only
   the writer's side may name the key behind it;
3. the box **opens under the relay's current grant key** — otherwise **400**. A wrap sealed to a
   retired key, or garbage, is refused at the door instead of being stored and skipped on every read.

### D. Serving (relay)

`GET /archives/{id}/contents` keeps its admission exactly: `findArchive` (the machine's deny,
#1490), then `CanRead`. After that, and only for a **user** caller when the relay holds a grant key
and the archive's workspace is `trusted`:

- for each epoch the response needs (the chunks' epochs, plus every epoch up to the projection's),
  the relay opens the `relay` wrap and re-seals `K_s` to each of the caller's live devices
  (`readerDevices`, as `/keys` does: the token's device when it names a live one, otherwise every
  live device; a token naming a revoked device gets nothing) **that holds no daemon grant for that
  epoch** — coverage is per device, as on `/keys`, because one device's grant does not open on
  another;
- a wrap must open to exactly a 32-byte key, at deposit and again when served;
- each re-seal is returned as a `grant` unwrap whose `senderPublicKey` is the relay grant public key,
  and is **not stored**, so access is decided again on every read;
- an owner or org wrap does not count as covering an epoch: it needs the account root or the org
  secret, and an owner who lost their root is the reader #649 is about. The reader keeps whichever
  unwrap opens first;
- a wrap that does not open (sealed before a key replacement) is skipped and logged;
- a read that names `grantMachineId`/`grantSessionId` (the fork restore, which opens grants with the
  *machine's* key) gets no re-seals: they are sealed to user devices and would only fail that open.

Clients need no change. The archive reader opens a `grant` unwrap with the device key against the
sender the response names, and does not pin an archive sender (#927 is private-mode work, #981).

### E. Lifecycle

- **Newly offered relay key.** On `RelayChange::Sealed` the forwarder asks its host to wrap archive
  keys for the relay (`ForwarderHost::refresh_archive_relay_wraps(false)`): every active archiver on
  that binding posts a relay wrap of its current `K_s` at its current epoch, without rotating.
- **Withdrawn or replaced relay key.** On `RelayChange::Removed` / `Replaced` the forwarder asks its
  host to rotate archive keys (`refresh_archive_relay_wraps(true)`). The rotation is **owed until it
  lands**: if the relay cannot be reached to claim the epoch, every later flush retries it first
  (with the same operation id) and seals nothing until it succeeds, and `finalize` leaves the
  archive `active` rather than completing it under the retired key. Rotations are serialised per
  archive, so two relay changes in a row never claim two epochs at once. Every active archiver on that
  binding claims a fresh epoch (`POST /archives/{id}/rotate-key`, with its lease) and wraps the new
  `K_s` to the owner/org keys and, after a replacement, to the new relay key; after a withdrawal there
  is no relay wrap at the new epoch. Epochs before the rotation keep their relay wraps: after a
  withdrawal the relay holds no key and serves nothing, and after a replacement those wraps no longer
  open and are skipped. Readers of those epochs still have every owner, org and grant unwrap they had.
- **Revoked member.** Serving is decided per request through the archive admission, so a member who
  loses access is served nothing from then on. A key they already downloaded still opens the epochs
  it covers, exactly as for live keys; revocation does not rotate archive keys (the #870 archive gap
  recorded on #169 stays open).
- **Untrusted workspace / no grant key.** `/owner` offers no relay grantee, so the daemon seals no
  relay wrap; the relay refuses one if it arrives anyway, and serves none.

### F. Known limits

- A relay key replacement leaves the relay unable to serve epochs sealed before it (above). The
  daemon cannot re-wrap them: it holds only the current `K_s`.
- No shipped daemon runs the archiver yet (`ArchiveEnvironment` has no production implementation),
  so B and E are library behaviour pinned by `cadre-archive` and `cadre-daemon` tests until archives
  return (#169).
