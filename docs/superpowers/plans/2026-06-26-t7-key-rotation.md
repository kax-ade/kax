# T7 — Revocation Key Rotation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a revoke event (a sharee loses access mid-session, an admin device is revoked, the org key is rotated), the daemon **rotates the per-session key `K_s → K_s'`**: new chunks are written under a NEW `keyId` epoch; new wraps (owner + org + remaining grants) are posted for `K_s'`; the revoked user is **NOT** issued a wrap. The read path already concatenates `(keyId, index)` ASC (T4) so existing chunks decrypt with the old `K_s` and new chunks with `K_s'`. **The manifest has been epoch-ready since T2** — no schema change needed.

**Architecture:**
- New REST: `POST /archives/:sessionId/rotate-key` (workspace admin or session owner) → the daemon receives a `session.rotate-key` event over the live channel.
- Daemon handler:
  1. Generate fresh `K_s'` symmetric key.
  2. Update `SessionKeyStore.set(sessionId, K_s')` AND publish a new `KeyGrant` for every **non-revoked** sharee (mirrors the existing share path; the revoked user's grant is NOT republished).
  3. Increment the archive's current `keyId` (relay returns `nextKeyId` in the rotate response).
  4. Seal `K_s' → ownerUPK` (and `→ OPK` if present) as new `ArchiveKeyWrap(keyId=nextKeyId)` rows. The OLD wraps stay (so historical chunks remain readable by their original recipients).
  5. From now on the archiver tags chunks with `keyId = nextKeyId`.
- Read path concat order is `(keyId, index)` ASC — already in T4's reader and the relay's manifest serializer (verified against the T4 F3 follow-up).

**Tech Stack:** TypeScript, existing `@cadre/crypto` (`generateSymmetricKey`), existing socket.io live channel, existing `SessionArchiver` from T3.

**Spec:** `docs/superpowers/specs/2026-06-26-transcript-archival-design.md` §10 (revocation 3-layer model: policy / key rotation / "fundamentally impossible"), §12 (T7), §15.

---

## What T7 builds (and what it does NOT)

| In scope | Out of scope |
|---|---|
| `POST /archives/:sessionId/rotate-key` — relay route + ACL + emit `session.rotate-key` | Cross-archive batch rotation |
| Daemon handler: rotate `K_s`, increment `keyId`, post new wraps, advance archiver | Periodic / scheduled rotation (spec §14 explicitly defers this) |
| Archiver: tag new chunks with current `keyId`; resume crash-recovery picks up the latest epoch from `findArchive` | A "revoke this user" UX — assumed the existing `removeShare` / `removeWorkspaceMember` flow exists; T7 just hooks in |
| Read concat order — `(keyId, index)` ASC at the relay + client | Decryption of old chunks with the NEW key (impossible by design; the wraps for the old `keyId` remain) |
| Tests: rotation creates a new epoch; new chunks land at `keyId=1`; the revoked user is denied; remaining sharees keep access; cross-epoch read works | Workspace-wide org-key rotation flow (admin-key rotation when an admin device is revoked) — designed-for, not in T7's revoke-trigger |
| Phase gate: workspace typecheck + tests + e2e | New crypto primitives — reuse `secretbox`/`box` |

---

## File Structure

**`packages/protocol/src/relay.ts`** — `ArchiveRotateKeyRequest`/`Response`, `SessionRotateKeyEvent`.

**`packages/relay/`**
- Modify: `src/archive/routes.ts` — `POST /archives/:sessionId/rotate-key` (admin-or-owner).
- Modify: `src/archive/routes.test.ts`.
- Modify: `src/store.ts`/`src/store-prisma.ts` — add `nextKeyIdFor(archiveId)` helper (max existing `keyId` + 1; or store `currentKeyId` on `SessionArchive` for O(1) — see Task 2).
- Modify: `src/archive/routes.ts` chunk-register: read `currentKeyId` from `SessionArchive` (not from the client) so the relay enforces "new chunks use the current epoch."

**`packages/daemon/`**
- Modify: `src/archive/archiver.ts` — `rotateKey()` method: regenerates K_s, increments local `keyId`, re-seals wraps.
- Modify: `src/manager.ts` — receive `session.rotate-key` event; call archiver.
- Modify: `src/forwarder.ts` — dispatch the new event.

**`packages/relay/src/live.ts`** — emit `session.rotate-key` to the machine.

**`packages/relay/prisma/schema.prisma`** — add `currentKeyId Int @default(0)` on `SessionArchive` (small migration).

**`packages/client/`**
- Create: `src/relay/archive-rotate.ts` + `.test.ts` (REST wrapper).
- The "revoke + rotate" UX itself can piggyback on the existing share-revoke surface — wire a checkbox / auto-trigger.

**Manifest concat order:** verify the relay returns chunks in `(keyId, index)` ASC; if T4 left it as `index`-only (F3 follow-up), fix it here.

---

## Conventions

- **Old wraps stay.** Rotation is forward-only: existing `ArchiveKeyWrap(keyId=N)` rows are NEVER deleted. They let historical viewers decrypt history.
- **Revoked user:** the relay refuses to mint `GET /contents` URLs for that user the moment their `KeyGrant` is deleted (T2's `effectiveRole` ≥ viewer + per-session grant). The daemon's rotation simply ensures no NEW wrap is sealed to them.
- **Idempotent rotation:** if rotate is called twice quickly, the second call advances `currentKeyId` by 1 again — that's fine, just slightly wasteful. Tests cover.
- **K_s' on existing sharees:** the daemon's `Forwarder.publishGrant` already handles new keys for existing sharees on the live channel (T3 verified). Just re-publish.
- **Commits:** Conventional Commits; scopes `relay`/`protocol`/`daemon`/`desktop`. No AI co-author trailer.
- **Codex dispatch:** as previous tasks.

---

## Task 1: Schema — `SessionArchive.currentKeyId`

**Files:** `packages/relay/prisma/schema.prisma`

Add:
```prisma
model SessionArchive {
  // ...existing fields
  currentKeyId Int @default(0)
}
```
Run `prisma migrate dev --name t7-archive-current-key-id`.

Update `SessionArchiveRow` to include `currentKeyId: number`. Update both stores' `createSessionArchive` to default to 0. Update `toSessionArchive`.

Tests: dual-store cases — create archive → `currentKeyId === 0`; bump → `currentKeyId === 1`.

Add a new method:
```ts
incrementArchiveKeyId(archiveId: string): Promise<number>; // returns the new currentKeyId
```
In-memory: atomic update on the Map row. Prisma: `update(...{ currentKeyId: { increment: 1 } })` and return.

Commit:
```
git add packages/relay/prisma/schema.prisma packages/relay/prisma/migrations packages/relay/src/store.ts packages/relay/src/store-prisma.ts packages/relay/src/store.test.ts
git commit -m "feat(relay): track currentKeyId on SessionArchive for rotation epochs"
```

---

## Task 2: Relay route — `POST /archives/:sessionId/rotate-key`

**Files:**
- Modify: `packages/protocol/src/relay.ts`
- Modify: `packages/relay/src/archive/routes.ts`
- Modify: `packages/relay/src/archive/routes.test.ts`
- Modify: `packages/relay/src/live.ts`

- [ ] **Step 1: Protocol**

```ts
export const ArchiveRotateKeyRequest = z.object({
  reason: z.string().optional(), // freeform note for audit (not used today)
});
export type ArchiveRotateKeyRequest = z.infer<typeof ArchiveRotateKeyRequest>;

export const ArchiveRotateKeyResponse = z.object({
  newKeyId: z.number(),
});
export type ArchiveRotateKeyResponse = z.infer<typeof ArchiveRotateKeyResponse>;

export const SessionRotateKeyEvent = z.object({
  type: z.literal("session.rotate-key"),
  sessionId: z.string(),
  archiveId: z.string(),
  newKeyId: z.number(),
});
export type SessionRotateKeyEvent = z.infer<typeof SessionRotateKeyEvent>;
```

- [ ] **Step 2: Route**

ACL: caller `effectiveRole ≥ admin` on workspace OR `principal.id === archive.ownerUserId`. The route:
1. Validates ACL.
2. Calls `store.incrementArchiveKeyId(archive.id)` → `newKeyId`.
3. Emits `session.rotate-key` on the live channel (`SessionRotateKeyEvent` with the new keyId). The daemon's archiver will respond by sealing fresh wraps + new chunks under that keyId.
4. Returns `{ newKeyId }`.

Tests:
- Admin can rotate → 200, `newKeyId === 1` after first call.
- Owner can rotate.
- Random member → 403.
- Calling twice → `newKeyId` advances each call.
- Archive does not exist → 404.

- [ ] **Step 3: Live emit + forwarder dispatch**

Same pattern as `session.fork` (T5). Add a `session.rotate-key` case in `forwarder.ts` that dispatches to a new `manager.handleSessionRotateKey(event)` method.

Commit:
```
git add packages/protocol/src/relay.ts packages/relay/src/archive/routes.ts packages/relay/src/archive/routes.test.ts packages/relay/src/live.ts
git commit -m "feat(relay): rotate-key endpoint + live emit (T7 revocation rotation)"
```

---

## Task 3: Chunk register uses `currentKeyId`

**Files:** `packages/relay/src/archive/routes.ts` (+ tests)

- [ ] **Step 1: Drop client-supplied `keyId`**

In `POST /archives/:sessionId/chunks`, ignore the `keyId` field in the request body (or remove it from the schema). Instead, read `currentKeyId` from the archive row and use it for the registered chunk + the object key.

This guarantees the daemon CANNOT register chunks under a stale epoch. (The schema's `ChunkRegisterRequest.keyId` is now unused; mark it deprecated or remove. Removing is the cleaner choice — bump the schema.)

- [ ] **Step 2: Tests**

After rotation, a subsequent chunk register lands at `keyId = newKeyId`. Verify the `objectKey` returned uses the new keyId path segment.

Commit:
```
git add packages/relay/src/archive/routes.ts packages/relay/src/archive/routes.test.ts packages/protocol/src/relay.ts
git commit -m "feat(relay): chunk register uses the archive's currentKeyId (relay-enforced epoch)"
```

---

## Task 4: Daemon archiver — `rotateKey()` + lifecycle hook

**Files:**
- Modify: `packages/daemon/src/archive/archiver.ts`
- Modify: `packages/daemon/src/archive/archiver.test.ts`
- Modify: `packages/daemon/src/manager.ts`
- Modify: `packages/daemon/src/forwarder.ts`

- [ ] **Step 1: `rotateKey(newKeyId)` on `SessionArchiver`**

```ts
async rotateKey(newKeyId: number): Promise<void> {
  if (this.state === undefined || this.state.status !== "active") return;
  if (newKeyId <= this.state.keyId) return; // idempotent / backwards no-op
  // 1. Generate fresh K_s'
  const newSessionKey = generateSymmetricKey();
  // 2. Replace in SessionKeyStore so future shares + chunks use it
  this.deps.sessionKeyStore.set(this.init.sessionId, newSessionKey); // throws on conflict — change set() to allow rotate via a separate API
  // 3. Re-seal K_s' → UPK and OPK (existing helper); these are NEW ArchiveKeyWrap rows at newKeyId
  await this.postKeyWraps(/* archive */ this.state.archive, newSessionKey, newKeyId);
  // 4. Update local state
  this.state.keyId = newKeyId;
  this.init.sessionKey = newSessionKey; // close over the new key for subsequent flushes
  // 5. The Forwarder publishes a fresh KeyGrant for each remaining sharee — wire this via a callback from the manager
  this.deps.onSessionKeyRotated?.(this.init.sessionId, newSessionKey);
}
```

`SessionKeyStore.set` currently throws on conflict (T3). Add a new method `rotate(sessionId, newKey)` that REPLACES the existing entry; or relax `set` to accept replacements but only via a flag. Prefer adding `rotate(sessionId, newKey)` for clarity.

`postKeyWraps` currently posts at `keyId=0` — extend its signature to accept `keyId` and post for that epoch.

- [ ] **Step 2: Manager wiring**

```ts
// in manager.ts
async handleSessionRotateKey(event: SessionRotateKeyEvent): Promise<void> {
  const archiver = this.archivers.get(event.sessionId);
  if (archiver === undefined) return;
  await archiver.rotateKey(event.newKeyId);
}
```
The forwarder dispatches the parsed event into this.

The "publish new grants to remaining sharees" path: after `rotateKey`, the `SessionKeyStore` now holds the new K_s. The forwarder's existing reconnect / re-share machinery uses `sessionKeyStore.entries()` to publish grants — call into that. (Look at `Forwarder.admitSharee` / `Forwarder.publishGrant` for the existing path.) The `onSessionKeyRotated` callback can be wired through the manager to re-publish.

- [ ] **Step 3: Tests**

- Existing chunks remain at `keyId=0` (verify counters do not double-count).
- After `rotateKey(1)`: a flush writes chunks at `keyId=1`.
- `postKeyWraps` calls land at `keyId=1` for `owner` (and `org` if present).
- `SessionKeyStore` for that session reflects the new key.

Commit:
```
git add packages/daemon/src/archive/archiver.ts packages/daemon/src/archive/archiver.test.ts packages/daemon/src/archive/key-store.ts packages/daemon/src/archive/key-store.test.ts packages/daemon/src/manager.ts packages/daemon/src/manager.fork.test.ts packages/daemon/src/forwarder.ts
git commit -m "feat(daemon): archiver.rotateKey — fresh K_s, new epoch, new wraps, re-publish grants"
```

---

## Task 5: Client REST wrapper + UX hook

**Files:**
- Create: `packages/client/src/relay/archive-rotate.ts` + `.test.ts`
- (Optional) Modify a share-revoke UI surface to auto-trigger rotation on revoke.

`rotateArchiveKey(base, token, sessionId, body?) → ArchiveRotateKeyResponse`.

For T7's autonomous build, the **automatic trigger** is the cleanest: when the relay processes `removeShare` / `removeWorkspaceMember` for a user with active session shares, it MAY auto-call the rotate path (server-side, no extra REST). For v1, **client-driven** rotation via a button on the share management UI is acceptable — the user explicitly clicks "Rotate now after revoke." Pick the lighter path: just expose the endpoint; UI integration is a follow-up.

Commit:
```
git add packages/client/src/relay/archive-rotate.ts packages/client/src/relay/archive-rotate.test.ts
git commit -m "feat(desktop): REST wrapper for archive key rotation"
```

---

## Task 6: Read path — confirm `(keyId, index)` ordering

**Files:**
- Modify: `packages/relay/src/store.ts` (in-memory) and `store-prisma.ts` — sort `listArchiveChunks` by `(keyId ASC, index ASC)`.
- Modify: `packages/relay/src/archive/routes.ts` — the `GET /archives/:sessionId/contents` response is already correctly sorted if the store is; otherwise sort at the route.
- Client (`packages/client/src/crypto/archive-reader.ts`) already sorts defensively (T4) — verify and add a test that mixes `keyId=0` and `keyId=1` chunks.

Tests:
- The relay manifest returns chunks ordered `[(keyId=0, index=0…N0), (keyId=1, index=0…N1)]`.
- The reader decrypts the keyId=0 chunks with `K_s` and keyId=1 with `K_s'`. Stitched together they form the original concatenated stream.

Wait — the **reader currently uses a single `K_s` from `unwrap`**. After T7, the reader must handle **two K_s values** (one per epoch). Extend `ArchiveContentsResponse.unwrap` to be a list keyed by `keyId`: `unwrap: Array<{ keyId, kind, boxed, nonce, senderPublicKey }>`. The relay returns one entry per `keyId` present in the chunks; the reader unwraps each (using owner USK or its grant, matched by `keyId`) and decrypts each chunk with the matching K_s.

This is the **only material protocol break** in T7. Update `ArchiveContentsResponse`, the relay's manifest builder, and the reader.

Commit:
```
git add packages/protocol/src/relay.ts packages/relay/src/archive/routes.ts packages/relay/src/archive/routes.test.ts packages/client/src/crypto/archive-reader.ts packages/client/src/crypto/archive-reader.test.ts packages/relay/src/store.ts packages/relay/src/store-prisma.ts
git commit -m "feat(relay,desktop): multi-epoch archive read — per-keyId unwrap material + ordering"
```

---

## Task 7: Phase gate

```
pnpm -r build && pnpm -r typecheck
export DATABASE_URL=$(grep ^DATABASE_URL packages/relay/.env | cut -d= -f2-)
pnpm --filter @cadre/protocol test
pnpm --filter cadre-relay test
pnpm --filter @cadre/client test
pnpm --filter cadred test
pnpm --filter @cadre/client test:e2e
```
All green → mark T7 complete → T1-T7 done.

---

## Self-Review

**Spec coverage (§10 + §12 T7):**
- Rotate `K_s` on revoke → Task 4 (daemon).
- New chunks under new `keyId` epoch → Tasks 1 (schema) + 3 (relay enforces) + 4 (daemon tags).
- Manifest epoch-ready from T2 → confirmed (Task 1 only adds `currentKeyId`; chunks/wraps already had `keyId`).
- Old recipients keep access to history → Task 6 (per-keyId unwrap material).

**Protocol break:** `ArchiveContentsResponse.unwrap` becomes an array. This is a **forward** change — pre-rotation archives have exactly one entry (`keyId=0`), so existing clients continue to work after the relay change (they consume `unwrap[0]`). The reader change handles both shapes by simply iterating. Document the migration: a deployed relay older than T7 returns the old shape; a newer relay returns the array. The client should accept both. Cleanest implementation: keep BOTH `unwrap` (old, single) and `unwraps` (new, array) on the response for one release; deprecate `unwrap`. **Choice for autonomous build:** simpler is better — the relay always emits the array; the client only reads the array; both ship together on the same branch. No external clients exist yet.

**Halt conditions:** `DATABASE_URL` missing; live channel dispatch unclear (handled by T5 pattern).
