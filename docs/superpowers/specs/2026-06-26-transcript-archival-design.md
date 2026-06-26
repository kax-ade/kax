# CADRE Transcript Archival & Recovery — Design Spec

**Date:** 2026-06-26
**Status:** Design — approved through brainstorming; libraries + auto-execution defaults pinned (§15); ready for per-phase planning.
**Scope:** Durable, end-to-end-encrypted archival of session transcripts to server-side
object storage so that a session survives the loss of the daemon machine that ran it. Covers:
**offline history** (read a past session from any authorized device even when the origin daemon
is offline) and **fork-resume** (restore an archived session onto a *different* daemon as a new
forked session). Includes the key/recovery model (per-user recovery key + self / guardian / org
recovery), the relay control plane, the daemon archiver, the read and fork flows, revocation,
retention, and failure handling.
**Location:** `packages/relay` (control plane + object-store integration), `packages/daemon`
(archiver + fork-restore), `packages/client` (read + fork UX), `packages/protocol` (schemas),
`packages/crypto` (key helpers). New infra: **MinIO** (S3-compatible object store).
**Phase:** DESIGN.md **Phase 6 (hardening / SaaS prep)**. Builds on the **already-landed User
System (U1–U6)** — accounts, `Device` + per-device keypairs, workspaces, the `effectiveRole`
resolver, device-auth flow — see `docs/superpowers/specs/2026-06-25-user-system-design.md`. This
spec **extends that code in place** (it is not gated on new User-System work); the only genuinely
new account-level primitive is the per-user recovery key (T1).

---

## 1. Decisions (locked during brainstorming)

| # | Decision |
|---|----------|
| A1 | **Goal:** recovery **+ offline history** (per-session, served back on demand). The relay durably holds per-session transcripts and serves them to an authorized user on a device that need not be the one that created the session. |
| A2 | **Trust:** **zero-knowledge** w.r.t. the relay/MinIO operator. Every stored artifact is ciphertext or metadata; the infrastructure holds no key it can open. Recovery is performed by *authorized humans holding key material*, never by the infrastructure. |
| A3 | **Artifact:** the **raw vendor JSONL** transcript (Claude `~/.claude/projects/**`, Codex `~/.codex/sessions/**`). On read it is normalized for rendering by the existing tail adapters; restored to a daemon it can drive `--resume` / `resume`. |
| A4 | **Resume = fork.** A restored session is started under a **new** session id that branches from the archived history (`parentSessionId` lineage), with its own fresh `K_s`. We never revive the same session id on a new daemon (avoids identity collision with mirror-discovery and the "original machine returns" problem). |
| A5 | **Scope:** per-workspace **opt-in** (`archiveEnabled`); **app-managed** sessions only. Human-started **mirrors are not archived** until **takeover** converts them to app-managed (the consent boundary); archival begins at the takeover point. |
| A6 | **Cadence:** **periodic chunked** delta uploads while the session runs (track the file's byte offset; every ~N s / N KB encrypt the new delta as a sequence-numbered chunk and upload), plus a final flush on session end. |
| A7 | **Data path:** **direct to object storage via relay-issued pre-signed URLs.** The relay is the control plane (authorize, mint short-TTL pre-signed `PUT`/`GET`, record manifest); daemons and clients move ciphertext **directly** to/from MinIO. The relay never touches the bytes. MinIO now; S3 in cloud. |
| A8 | **Recovery key is user-based, not workspace-based.** No workspace-wide skeleton key. Each session's `K_s` is sealed to the **session owner's** recovery public key. The blast radius of a compromised device is one user's sessions (plus what was explicitly shared to them). |
| A9 | **Recovery mechanisms:** **A (self-recovery code)** is baseline for every user; the workspace selects **B (per-user guardians)** or **C (org threshold key)** — or neither — via a `recoveryMode` setting. Both B and C are implemented. |
| A10 | **Revocation (v1):** policy revocation (delete the per-session `KeyGrant` + ACL) + short pre-signed-URL TTL + an **epoch-ready manifest** (chunks carry a `keyId`). Cryptographic **key rotation on revoke** (T7) is a designed-for fast-follow, not v1. |
| A11 | **Libraries pinned:** object store client = **`@aws-sdk/client-s3`** + `@aws-sdk/s3-request-presigner` (relay only — daemons/clients use plain `fetch()` against pre-signed URLs); Shamir = **`shamir-secret-sharing`** (browser-safe, runs client-side in the Tauri webview); recovery-code KDF = **`hash-wasm`** Argon2id (browser-safe — the KDF runs **client-side**, since the recovery code never reaches the relay). `@node-rs/argon2` stays for **server-side password** hashing only (it is native Node, not webview-safe). |
| A12 | **Built on landed code:** the User System (U1–U6) is already implemented; this spec **extends it in place** (no new User-System phase is a precondition). The whole feature is intended to run in **autonomous mode** end-to-end — §15 fixes every default so no phase stalls on a human gate. |

---

## 2. Threat model & the zero-knowledge property

The relay and MinIO operator see only ciphertext and metadata. Audit of every new artifact:

| Artifact (relay / MinIO) | Content | Operator can read? |
|---|---|---|
| MinIO chunk objects | `secretbox(K_s)` ciphertext | No |
| `User.recoveryPublicKey` (`UPK`), `Workspace.orgRecoveryPublicKey` (`OPK`) | public keys | N/A |
| `User.recoveryCodeWrap` (`box(USK → Argon2(code))`) | ciphertext | No |
| `ArchiveKeyWrap` (`box(K_s → UPK or OPK)`) | ciphertext | No |
| per-session `KeyGrant` (`box(K_s → device)`) | ciphertext | No |
| `RecoveryShare` / `OrgRecoveryShare` (sealed Shamir shares) | ciphertext | No |
| manifest rows (chunk index, size, vendor, `parentSessionId`) | metadata | Yes — metadata only |

The manifest is the same category as today's `encryptedMeta` + routing metadata. **No new
plaintext content reaches the server.**

**Two accepted threat-surface shifts** (deliberate, documented):

1. **Transient → durable retention.** Today the relay only *passes* ciphertext through and forgets
   it; now ciphertext is *stored*. This is the explicit carve-out from DESIGN.md's locked "relay
   never carries/retains session payloads" decision — see §13.
2. **Key-compromise blast radius over time.** With live-only forwarding, a stolen key exposed only
   what was live at that moment; with a durable archive, a *future* key compromise decrypts the
   *retained history* that key covers. Mitigated by A8 (no skeleton key — per-user scope), short
   URL TTLs, and the in-ceremony-only nature of B/C recovery keys.

"Zero-knowledge" here means **w.r.t. the infrastructure** (relay/MinIO). The org-recovery quorum
(mechanism C) is an *intentional authorized human capability*, not the infrastructure, and it never
lets the relay itself read anything.

---

## 3. Key & recovery model

### 3.1 Keys

| Key | Type (`@cadre/crypto`) | Held by | Role |
|---|---|---|---|
| **`K_s`** — per-session key | `secretbox` symmetric (exists) | the daemon running the session | encrypts the transcript chunks |
| **`(UPK, USK)`** — user recovery keypair (**new**) | `box` curve25519 | `UPK` public on relay; `USK` sealed to each of *that user's own* devices | the user's account-level recovery key |
| **device keypair** | ed25519 → curve25519 (exists; `convertPublicKey`/`convertSecretKey`) | each device | unwraps `USK` and per-session `KeyGrant`s |
| **`(OPK, OSK)`** — org recovery keypair (**new, mode C only**) | `box` curve25519 | `OPK` public on relay; `OSK` never assembled except in an M-of-N admin ceremony (Shamir shares sealed to admin devices) | org-wide recovery custodian key |

All sealing reuses the existing `boxSeal`/`boxOpen` (asymmetric) and `secretboxSeal`/`secretboxOpen`
(symmetric) helpers in `packages/crypto/src/index.ts`. Recovery-code KDF uses Argon2 (reuse the
`@node-rs/argon2` dependency the User System U1 introduces). Shamir Secret Sharing (for B and C)
needs a new dependency (see §11).

### 3.2 Two independent unwrap paths to `K_s`

`K_s` decrypts the chunks. A reader obtains `K_s` by **whichever path they are entitled to** —
these must not be conflated:

| Path | Who | Scope | Use |
|---|---|---|---|
| **Per-session `KeyGrant`** (`box(K_s → device)`) | whoever a session/machine is shared with | exactly the shared session(s) | **scoped sharing** |
| **Owner `ArchiveKeyWrap`** (`box(K_s → UPK_owner)`) | the session owner | the owner's own sessions | **owner read + recovery (A/B)** |
| **Org `ArchiveKeyWrap`** (`box(K_s → OPK)`) | org recovery quorum (mode C) | every archive in the workspace | **org recovery (C)** |

The chunks are encrypted **once** with `K_s`; every authorized principal just holds their own
sealed copy of `K_s`. Scoped sharing therefore rides the **existing** per-device `KeyGrant`
mechanism — it does **not** require any recovery key.

### 3.3 Recovery mechanisms

- **A — self-recovery code (baseline, always provisioned).** At enrollment the client generates the
  user's `(UPK, USK)` and a one-time high-entropy **recovery code** shown once. It Argon2-derives a
  key from the code, stores `box(USK → Argon2(code))` as `User.recoveryCodeWrap`, and seals `USK` to
  the user's current device(s). The code never touches the server. Covers **"I lost all my devices
  but I'm still here."**
- **B — per-user guardians (workspace `recoveryMode = "guardians"`).** The user's `USK` is split with
  Shamir (e.g. 2-of-3); each share is sealed to a designated **guardian device** (`RecoveryShare`).
  Recovering user U requires a quorum of **U's** guardians; the reconstructed `USK` opens **only U's**
  archives, then is discarded. **No global key exists.** Maintenance is per-user (re-share when a
  guardian changes). Covers **"the user is unavailable"** with minimal blast radius.
- **C — org threshold key (workspace `recoveryMode = "org-key"`).** One org keypair `(OPK, OSK)`;
  archiving additionally seals `K_s → OPK`. `OSK` is split with Shamir across **admin devices**
  (`OrgRecoveryShare`, M-of-N) and is **assembled only during a recovery ceremony**, then discarded.
  Reconstructing `OSK` opens **every** workspace archive — a quorum-gated skeleton key that never
  stands on the relay/daemon. Maintenance is O(1) org-wide (re-share when an admin changes). Covers
  **"the user is unavailable"** with the lowest operational cost.

B vs C tradeoff: **B** distributes trust per user (blast radius = one user; no global key) at
O(users) maintenance; **C** centralizes recovery into one quorum-gated key (blast radius = whole
workspace once reconstructed) at O(1) maintenance. The workspace chooses.

### 3.4 What archiving seals

When a session is archived the daemon seals `K_s` to:
- the **owner's `UPK`** (always) → `ArchiveKeyWrap(recipient="owner")`, and
- the **`OPK`** (only if `recoveryMode = "org-key"`) → `ArchiveKeyWrap(recipient="org")`.

Shared grantees get the **existing** per-session `KeyGrant` (unchanged). Mechanisms A and B both
ultimately reconstruct the owner's `USK` and then open the `owner` wrap; mechanism C opens the `org`
wrap. The daemon never needs `USK`, `OSK`, or any Shamir share.

**Prerequisite:** a session is archived only if its owner has provisioned a `UPK`. A session owned by
a user without a recovery key is **not** archived (logged), never archived unrecoverably.

---

## 4. Data model (relay, Prisma)

Additions to the User System schema. Per User System §11.1 (the **two-store rule**), every new store
method lands in the `RelayStore` interface **and both** `InMemoryRelayStore` and `PrismaRelayStore`,
with `store.test.ts` cases passing against both.

```prisma
model User {                       // + on the user-system User
  recoveryPublicKey String?        // UPK; set when the user provisions recovery
  recoveryCodeWrap  String?        // A: box(USK → Argon2(code)) — relay can't open
}

model Workspace {                  // + on the user-system Workspace
  archiveEnabled       Boolean @default(false)   // opt-in scope (A5)
  archiveRetentionDays Int     @default(0)        // 0 = keep forever
  recoveryMode         String  @default("none")  // "none" | "guardians" | "org-key"
  orgRecoveryPublicKey String?                   // OPK; set when recoveryMode = "org-key"
}

model SessionArchive {
  id              String   @id @default(cuid())
  sessionId       String   @unique
  workspaceId     String
  ownerUserId     String                 // whose UPK K_s is sealed to
  vendor          String                 // "claude" | "codex"
  status          String                 // "active" | "complete" | "failed"
  chunkCount      Int      @default(0)
  totalBytes      BigInt   @default(0)
  parentSessionId String?                // fork-resume lineage
  createdAt       DateTime @default(now())
  updatedAt       DateTime
  @@index([workspaceId])
  @@index([sessionId])
}

model ArchiveChunk {
  archiveId String
  index     Int                          // append order
  keyId     Int      @default(0)         // key-epoch (revocation rotation, T7)
  objectKey String                       // MinIO key
  nonce     String                       // secretbox nonce
  size      Int
  confirmed Boolean  @default(false)     // true after upload acked (GC unconfirmed)
  @@id([archiveId, index])
}

model ArchiveKeyWrap {                   // recovery wraps only (owner + org)
  archiveId       String
  keyId           Int    @default(0)
  recipient       String                 // "owner" | "org"
  boxed           String                 // box(K_s → UPK | OPK)
  nonce           String
  senderPublicKey String
  @@id([archiveId, keyId, recipient])
}

model RecoveryShare {                    // B: shares of a USER's USK
  id               String @id @default(cuid())
  userId           String
  guardianDeviceId String                // sealed to this device
  threshold        Int
  totalShares      Int
  sealedShare      String                // box(share → guardian device pub)
  nonce            String
  createdAt        DateTime @default(now())
  @@index([userId])
}

model OrgRecoveryShare {                 // C: shares of the workspace OSK
  id            String @id @default(cuid())
  workspaceId   String
  adminDeviceId String
  threshold     Int
  totalShares   Int
  sealedShare   String
  nonce         String
  createdAt     DateTime @default(now())
  @@index([workspaceId])
}
```

**Reuse, don't duplicate:** shared grantees keep using the existing `KeyGrant` table; `ArchiveKeyWrap`
holds only the `owner`/`org` recovery wraps.

---

## 5. Object layout (MinIO)

- Bucket `cadre-archives`.
- Key `ws/{workspaceId}/sess/{sessionId}/{keyId}-{index}.bin` — `secretbox(K_s)` ciphertext.
- The relay mints **short-TTL** pre-signed `PUT` (daemon) / `GET` (reader) URLs; it never proxies
  bytes. Short TTL bounds the window in which a just-revoked reader could still fetch ciphertext.
- Self-host: MinIO is one extra container. The relay validates bucket + credentials at startup; a
  workspace cannot flip `archiveEnabled` on until the object store validates.

---

## 6. Flow — Archive (daemon, periodic chunked)

1. **Register.** On spawn of an app-managed session (or a mirror at takeover) in an
   `archiveEnabled` workspace, the daemon calls `POST /archives { sessionId, vendor, ownerUserId }`.
   The relay creates `SessionArchive(status="active")` and returns `ownerUPK` (+ `OPK` if mode C).
   If the owner has no `UPK`, the relay declines and the daemon skips archival (logged).
2. **Seal keys (once).** The daemon seals `K_s → ownerUPK` (and `→ OPK` if mode C) and posts the
   `ArchiveKeyWrap` rows.
3. **Chunk loop.** The daemon tails the vendor JSONL by **byte offset** (same size-delta machinery as
   `MirrorDiscovery`, which already tracks `lastSize`). Every ~N s / N KB: read the new delta bytes
   from `lastOffset`, `secretbox`-seal with `K_s`, request a pre-signed `PUT`
   (`POST /archives/:id/chunks` → `{ index, objectKey, putUrl }`), upload ciphertext directly to
   MinIO, confirm (`PUT /archives/:id/chunks/:index { size, nonce }` → sets `confirmed=true`,
   increments `chunkCount`/`totalBytes`), advance `lastOffset`.
4. **Finalize.** On session end: final flush + `PATCH /archives/:id { status:"complete" }`.

All archive I/O is **best-effort and off the session's critical path** (see §9).

---

## 7. Flow — Read (any authorized device, daemon-independent)

1. `GET /archives/:sessionId`. The relay checks `effectiveRole(caller, session) ≥ viewer` (User
   System §5 resolver) and returns the chunk list (`index`, `keyId`, `size`) + the **caller's**
   unwrap material (their `KeyGrant` if shared, or the `owner` `ArchiveKeyWrap` if they are the
   owner) + short-TTL pre-signed `GET` URLs.
2. The device unwraps `K_s` (device key → grant, or `USK` → owner wrap; `USK` itself comes from the
   device's synced copy or a recovery ceremony), pulls each chunk from MinIO, `secretbox`-opens,
   concatenates by `(keyId, index)` → raw JSONL.
3. The existing **tail adapter** normalizes the JSONL into the vendor-agnostic event stream → the
   client renders it. **No source daemon is involved** — the read path is relay (policy + grant +
   URL) + MinIO (bytes), both of which outlive the daemon.

This is also the mechanism by which a shared user can view a session whose origin daemon is offline
(brainstorm Q1/Q2): the per-session `KeyGrant` persists on the relay independently of the daemon.

---

## 8. Flow — Fork-resume (target daemon, mediated by the user device)

1. The user selects archived session **X** + a **target daemon D** (same workspace; caller has
   `≥ member` on D).
2. The user's device — which can already open `K_s` (own grant / `USK`) — **re-seals just that `K_s`**
   to D's machine key as a new per-session `KeyGrant` under a **new** session id, then calls
   `POST /archives/:sessionId/fork { targetMachineId }`. (The daemon never receives `USK`/`OSK` —
   least privilege.)
3. D pulls X's chunks (pre-signed `GET`), decrypts with `K_s`, writes the JSONL into its local vendor
   directory under the new session id (reconstructing the vendor-expected path: Claude project-hash
   dir; Codex rollout naming), and starts the agent with `--resume` / `resume`.
4. The result is a fresh **app-managed** session with `parentSessionId = X` and its own new `K_s'` /
   archive. `MirrorDiscovery.claimedPaths` prevents double-adoption of the restored transcript.

---

## 9. Lifecycle, retention, and failure handling

### 9.1 Lifecycle & scope
- `active` (running, chunks accumulating) → `complete` (ended, final flush) → GC per retention.
  `failed` if archiving errors irrecoverably.
- The archive is **decoupled from the live `Session` row**: deleting/expiring the session-registry
  row does **not** delete the archive (history outlives the session). Archive deletion is explicit or
  retention-driven only.

### 9.2 Retention, GC & deletion
- `Workspace.archiveRetentionDays` (0 = forever, default). A periodic GC sweep deletes
  `SessionArchive` + its MinIO objects past the window.
- `DELETE /archives/:sessionId` (owner or workspace admin) removes chunks from MinIO and the rows —
  unlike revocation, deletion is **real**.
- **Consistency:** chunk rows are written **intent-first** (`confirmed=false`), then upload is
  confirmed; a sweep GCs unconfirmed chunks older than the URL TTL, so a failed upload never leaves a
  row claiming data that isn't there.

### 9.3 Failure modes
1. **Archival never blocks or breaks the live session.** All archive I/O is off the critical path.
   Relay/MinIO unreachable → the daemon buffers the delta (bounded) and retries with backoff; the
   session runs untouched. Persistent failure / buffer overflow → mark archive `failed`, log/alert,
   session continues.
2. **Crash mid-session:** the byte offset is the source of truth. On restart the daemon recomputes the
   next offset from the sum of confirmed chunk sizes and resumes; chunk index is deterministic from
   offset, so a re-upload simply overwrites the same object key (idempotent).
3. **Arbitrary chunk boundaries are safe:** we archive raw bytes and parse only after concatenating the
   full stream on read, so a chunk splitting a JSON line is harmless.
4. **Pre-signed URL expires mid-upload:** request a fresh one and retry.
5. **Reader passes the ACL but holds no key:** explicit "no key for this archive" error, never a crash.
6. **Object store unconfigured (self-host):** the relay refuses to enable `archiveEnabled` until MinIO
   credentials validate at startup.

---

## 10. Revocation

Three layers, strongest to weakest enforcement:

1. **Policy revocation (v1, enforceable immediately).** Delete the revoked user's per-session
   `KeyGrant` + ACL. `effectiveRole` then denies, so the relay refuses the manifest and **mints no new
   pre-signed URLs**. The only residual window is the TTL of a URL the user already holds — hence
   **short TTLs**. Covers everything the user has not already fetched.
2. **Key rotation (T7, fast-follow, cryptographic).** Rotate `K_s → K_s'`; seal subsequent chunks under
   a new `keyId` epoch; re-grant `K_s'` to remaining viewers + recovery wraps but **never** to the
   revoked user. The manifest is **epoch-ready from T2** (`ArchiveChunk.keyId`, `ArchiveKeyWrap.keyId`),
   so this lands without a schema migration. Cuts the revoked user off from *future* content.
3. **Fundamentally impossible:** anything already decrypted/downloaded — identical to the live-sharing
   model today. Revocation prevents future access; it cannot make a party forget.

The A8 decision (recovery key is per-user, not a workspace skeleton) is what makes revocation
tractable: revoking a shared user is a per-session `KeyGrant` delete, never a re-key of a workspace-wide
secret.

---

## 11. Dependencies & new libraries

**Landed code this extends (verified present, not pending):**
- **U1** — accounts + `Device` model + per-device keypairs (`packages/relay/prisma/schema.prisma`;
  `@node-rs/argon2` already a relay dependency).
- **U2** — workspaces + the `effectiveRole` resolver (`packages/relay/src/effective-role.ts`, wired
  into `live.ts`/`app.ts` and daemon `manager.ts`).
- **U4** — device-auth flow (`DeviceAuthRequest`) — the hook for syncing `USK` to a newly enrolled
  device.
- **Phase 2 takeover** — `packages/daemon/src/manager.ts` (+ `takeover.e2e.test.ts`,
  `codex-takeover.e2e.test.ts`) — the boundary at which a mirror becomes archivable.

**New libraries (pinned — see A11):**
- **`@aws-sdk/client-s3`** + **`@aws-sdk/s3-request-presigner`** — S3-compatible object-store client.
  Declared in `packages/relay/package.json` **only**; daemons and clients never import it (they
  `fetch()` the pre-signed URLs). Same code path for MinIO (self-host) and S3 (cloud).
- **`shamir-secret-sharing`** — browser-safe SSS (Uint8Array, GF(256)) for mechanisms B and C; split
  and reconstruct run client-side in the Tauri webview, so it ships in the client/shared layer
  alongside `@cadre/crypto`, not only the relay.
- **`@node-rs/argon2`** — recovery-code KDF (mechanism A); already a relay dependency from U1.

---

## 12. Phasing (each phase = its own implementation plan)

| Phase | Scope | Depends on |
|---|---|---|
| **T1 — Recovery key foundation (mechanism A)** | `User.recoveryPublicKey`/`recoveryCodeWrap`; provision `UPK`/`USK` at enrollment; sync `USK` to new devices; self-recovery via code; Argon2 KDF helper | U1, U4 |
| **T2 — Storage + relay control plane** | MinIO wiring + pre-signed `PUT`/`GET`; `SessionArchive`/`ArchiveChunk`/`ArchiveKeyWrap` (both stores); `archiveEnabled` setting; chunk register/confirm endpoints; GC sweeps | U2 |
| **T3 — Daemon archiver (chunker)** | tail-by-offset, seal deltas with `K_s`, upload, seal `K_s→UPK` (+`OPK`) at start, crash-resume, best-effort/non-blocking; wire into app-managed spawn + takeover | T1, T2 |
| **T4 — Read path (offline history)** | `GET /archives/:sessionId` + ACL + caller unwrap material; client decrypt→concat→adapter-normalize→render; "view archived/offline session" GUI | T2, T3 |
| **T5 — Fork-resume** | `POST …/fork`; user-device re-seal `K_s`→target daemon; daemon download+decrypt+restore+`--resume`/`resume` (Claude + Codex path reconstruction); `parentSessionId`; GUI "fork to machine" | T3, T4 |
| **T6 — Org recovery (B + C) + workspace settings** | `recoveryMode`; B guardians (`RecoveryShare`, per-user Shamir, quorum ceremony); C org key (`orgRecoveryPublicKey`, `OrgRecoveryShare`, `K_s→OPK` wrap, admin quorum); Shamir lib; recovery UI | T1, T2/T3 |
| **T7 — Revocation key rotation (fast-follow)** | rotate `K_s` on revoke; new chunks under a new `keyId` epoch (manifest is epoch-ready from T2) | T3 |

**Recommended order:** T1 → T2 → T3 → T4 → T5 → T6, with T7 as a fast-follow. T1 and T2 can partly
parallelize (account/crypto vs storage/relay); T6 last because mechanism A already covers the common
recovery case. Per CLAUDE.md, coding tasks dispatch to **Codex** (`gpt-5.5`, `danger-full-access`,
`never` approval, `cwd` = repo root) with the two-stage Claude review; Conventional Commits, scopes
`relay`/`daemon`/`cli`/`desktop`/`protocol` (+ `crypto`/`security`), no AI co-author trailers.

### Testing strategy
- **Crypto round-trips:** seal/open `K_s` via owner `UPK`, per-session grant, recovery code (A), Shamir
  reconstruct (B, C); assert M−1 shares reveal nothing.
- **Chunker units:** offset tracking, delta extraction, resume-from-offset after simulated crash,
  idempotent re-upload, concat→original-bytes, torn-line safety.
- **Two-store rule:** every new store method tested against both `InMemoryRelayStore` and the Prisma store.
- **Pre-signed flow:** mock MinIO; assert the relay never receives bytes; assert TTL.
- **ACL gating:** read/fork allowed by `effectiveRole`; a revoked user is denied the manifest *and* URLs.
- **E2E:** spawn app-managed session in an enabled workspace → archive → kill the daemon → read from a
  *different* device → fork-resume onto a *second* daemon → assert continuity + `parentSessionId`.
  Claude and Codex variants.
- **Failure injection:** MinIO down → session unaffected + archive retries/fails cleanly; crash
  mid-chunk → clean resume.

---

## 13. DESIGN.md carve-out (required doc change)

DESIGN.md's locked decisions state "Relay never carries session payloads" and "relay sees only
ciphertext + routing metadata" (§1 locked decisions; §3 connection model; §5 P2P data path). This
feature introduces **durable, opt-in, end-to-end-encrypted archival**: the relay/MinIO durably
**retains ciphertext** but still holds **no key it can open**. DESIGN.md (§5 and/or §10 security, and
the Phase 6 row) must be updated to record this as an explicit, bounded exception — *the relay retains
encrypted payloads only when a workspace opts in; it can decrypt none of them*.

---

## 14. Out of scope (this spec)

- Append-only **audit log** (separate DESIGN.md §10 effort).
- **Continuous / near-zero-RPO** streaming cadence (periodic chunked chosen; a future mode).
- Archiving human-started mirrors **before** takeover (deliberate privacy boundary).
- **Cross-workspace** archive sharing / moving archives between workspaces.
- **Chunk compression** (compress-before-encrypt) — a worthwhile storage/bandwidth win, deferred as a
  T3 enhancement.
- **Full-text search** over archived history.
- **Scheduled/periodic** key rotation (T7 is revocation-triggered only).
- **Web / mobile** read path (desktop GUI first; the decrypt logic is client-shared, so web follows).
- **Non-S3 backends** (GCS / Azure) — S3-compatible (MinIO) only for v1.
- An **opt-in printed recovery code for org-less workspaces beyond mechanism A**, and
  **share-to-teammate-for-redundancy** patterns — noted future softeners, not v1.

---

## 15. Decisions for autonomous execution (defaults — a human in the loop may override)

The feature is intended to run **fully autonomously across T1–T7** (the same full-auto pattern as
User System §9). Apply these defaults and proceed without asking; the per-phase loop is:
`writing-plans` against the phase's sections → self-review the plan against this spec → dispatch
coding tasks to **Codex** (`gpt-5.5`, `danger-full-access`, `never` approval, `cwd` = repo root) →
two-stage Claude review of every diff → gate each commit on `pnpm -r typecheck` + the phase's tests
(GUI phases T4/T6 additionally on a clean `pnpm --filter @cadre/client test:e2e`). Halt only on a
true external blocker (Codex MCP unreachable; no `DATABASE_URL` for migrations; no object-store
credentials for T2+ live tests) — never to ask a preference.

### 15.1 Pinned parameters
- **Libraries:** per A11 — `@aws-sdk/client-s3` (+ presigner) on the relay; `shamir-secret-sharing`
  client-side; **`hash-wasm`** Argon2id for the client-side recovery-code KDF (`@node-rs/argon2`
  stays for server-side password hashing only).
- **Cadence:** flush a chunk every **10 s OR 256 KiB**, whichever comes first; always a final flush on
  session end.
- **Pre-signed URL TTL:** **300 s** (`ARCHIVE_URL_TTL`, configurable).
- **Shamir thresholds:** B (guardians) default **2-of-3** per user; C (org key) default **3-of-5**
  across admin devices — both configurable at provisioning.
- **Retention:** `archiveRetentionDays` default **0** (keep forever).
- **Setting defaults:** `archiveEnabled = false`, `recoveryMode = "none"` (opt-in; implementing all
  mechanisms does not enable them).
- **MinIO:** bucket `cadre-archives`; env on the relay — `S3_ENDPOINT`, `S3_REGION`,
  `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `ARCHIVE_URL_TTL` (read in
  `packages/relay/src/server.ts`, threaded through `AppDeps`).

### 15.2 Repo orientation (where each phase works)
- **Schema / store (every relay phase):** edit `packages/relay/prisma/schema.prisma`, then
  `prisma:generate` + `prisma migrate dev`. Honor the **two-store rule** (User System §11.1): each
  new method goes in the `RelayStore` interface and **both** `store.ts` (`InMemoryRelayStore`) and
  `store-prisma.ts`, with `store.test.ts` cases passing against both.
- **T1 (recovery key):** `packages/relay/src/app.ts` (provision/recover endpoints),
  `packages/crypto/src/index.ts` (add Argon2-KDF wrap helper), client device-auth enrollment in
  `packages/client` (generate `(UPK,USK)` + recovery code; seal `USK` to new devices). Protocol
  schemas in `packages/protocol/src/relay.ts`.
- **T2 (storage + control plane):** new `packages/relay/src/archive/` (store methods + pre-signed URL
  service + GC sweep); routes in `app.ts`; env/deps in `server.ts`.
- **T3 (daemon archiver):** new `packages/daemon/src/archive/` reusing the size-delta tail machinery
  from `packages/daemon/src/mirror-discovery.ts`; wire into session spawn in
  `packages/daemon/src/manager.ts` and the takeover path; seal via `@cadre/crypto`.
- **T4 (read):** read endpoint in `app.ts`; client decrypt+concat+normalize using the existing tail
  adapters (`packages/adapter/src/claude-tail`, `codex-tail`); GUI surfaces in `packages/client`
  (view via the GUI dev framework — `pnpm --filter @cadre/client screenshots` / `test:e2e`,
  scenarios in `src/scenarios/registry.tsx`).
- **T5 (fork-resume):** `fork` endpoint + daemon restore-and-`--resume` in
  `packages/daemon/src/manager.ts` (vendor path reconstruction via the tail-`locate` modules);
  client "fork to machine" UX.
- **T6 (org recovery B+C):** `shamir-secret-sharing` in the client/shared layer; `RecoveryShare` /
  `OrgRecoveryShare` store + endpoints; `recoveryMode` workspace setting + recovery UI.
- **T7 (rotation):** rotate `K_s` on revoke; the `keyId` epoch fields exist from T2 so no migration.
- **DESIGN.md (do in T2, the first payload-retaining phase):** apply the §13 carve-out.

Commits follow Conventional Commits, scopes `relay`/`daemon`/`cli`/`desktop`/`protocol` (+ `crypto`,
`security`), no AI co-author trailers.
