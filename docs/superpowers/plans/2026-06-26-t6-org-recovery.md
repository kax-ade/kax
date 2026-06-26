# T6 — Org Recovery (B + C) + Workspace Settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the two **multi-party** recovery mechanisms on top of mechanism A (T1):
- **B (guardians):** the user's `USK` is split with **Shamir** across **guardian devices**. Recovering user U requires a quorum of U's guardians; the reconstructed `USK` opens only U's archives.
- **C (org-key):** one workspace keypair `(OPK, OSK)`. Every archive seals `K_s → OPK` (already plumbed in T2/T3 via `recoveryMode`). `OSK` is split across **admin devices** (Shamir). A quorum reconstructs `OSK`, which opens **every** archive's `org` wrap.

In both cases, **secret reconstruction happens client-side** in the Tauri webview; the relay only stores ciphertext shares and never holds an openable key.

**Architecture:**
- New REST + store for `RecoveryShare` (per-user, mechanism B) and `OrgRecoveryShare` (per-workspace, mechanism C). Both tables already partially mentioned in spec §4 — implement faithfully.
- New client-side **Shamir** integration using **`shamir-secret-sharing`** (the pinned A11 lib).
- Workspace-settings GUI to configure `recoveryMode` (none / guardians / org-key) and provision the keypair + shares.
- Recovery UI: enter a quorum of shares, reconstruct, decrypt one archive's key wrap, render through the existing T4 read path.
- `K_s → OPK` archiving wrap is **already** sealed by the daemon archiver (T3) when `OPK` is set — no daemon change needed.

**Tech Stack:** TypeScript, `shamir-secret-sharing` (NEW dep on `@cadre/crypto`), `@cadre/crypto` existing helpers, Fastify + zod, React/Tauri.

**Spec:** `docs/superpowers/specs/2026-06-26-transcript-archival-design.md` §3.3 (B + C), §3.4 (what archiving seals), §4 (`RecoveryShare`, `OrgRecoveryShare`), §11 (libraries), §12 (T6), §15.1 (thresholds: B = 2-of-3, C = 3-of-5 default).

---

## What T6 builds (and what it does NOT)

| In scope | Out of scope |
|---|---|
| `shamir-secret-sharing` integration on `@cadre/crypto` (split/combine helpers; round-trip tests; M-1 shares reveal nothing) | New crypto primitives (reuse `box`/`secretbox`) |
| Prisma + store for `RecoveryShare` (B) and `OrgRecoveryShare` (C) | Workspace-wide rekey on revoke (T7) |
| REST: `POST /auth/recovery/shares` (B provision); `GET /auth/recovery/shares` (list own guardian shares); `POST /workspaces/:id/org-recovery` (C provision: `OPK` + admin shares); `GET /workspaces/:id/org-recovery/shares` (admin lists own shares) | Auto-rotation on admin device revoke (track as follow-up) |
| Recovery ceremony endpoints: `POST /auth/recovery/shares/:userId/issue` (a guardian releases their share to the recovering user — over relay because the recovering user has no device yet); `POST /workspaces/:id/org-recovery/shares/issue` (admin releases their share to an admin quorum coordinator) | Live "ceremony" UX with multi-tab coordination — single-flow form for v1 |
| Workspace settings PUT extension: `recoveryMode` already exists from T2; this phase enforces consistency (e.g. setting `org-key` requires `orgRecoveryPublicKey` AND OrgRecoveryShare rows) | Switching recoveryMode mid-flight rekeys nothing (already documented as a deferred design choice) |
| Client UX: workspace settings tab; provision guardians/org-key; "Recover archives" ceremony surface | Mobile/web client |
| `K_s → OPK` seal: ALREADY done by T3 archiver when `OPK` is present on the workspace — verify and add an integration test | A printed paper backup for B/C — A is the printed-code path; B/C use device-sealed shares |

---

## File Structure

**`packages/crypto/`**
- Modify: `package.json` (add `shamir-secret-sharing`).
- Modify: `src/index.ts` (export `splitShares(secret, threshold, total)`, `combineShares(shares[])`).
- Test: `src/index.test.ts`.

**`packages/protocol/src/relay.ts`** — share schemas.

**`packages/relay/`**
- Modify: `prisma/schema.prisma` (`RecoveryShare`, `OrgRecoveryShare`).
- Modify: `src/store.ts` + `src/store-prisma.ts` (+ `runStoreSuite` cases).
- Create: `src/recovery.routes.ts` (B endpoints) + `.test.ts`.
- Create: `src/org-recovery.routes.ts` (C endpoints) + `.test.ts`.
- Modify: `src/app.ts` (wire the new routes).

**`packages/client/`**
- Create: `src/crypto/shamir.ts` — wrappers around the lib that handle b64 input/output and the relay's `sealedShare` (each share boxed to its target device).
- Create: `src/crypto/shamir.test.ts`.
- Create: `src/relay/recovery-shares.ts` + `.test.ts`.
- Create: `src/relay/org-recovery.ts` + `.test.ts`.
- Create: `src/components/RecoveryConfigPanel.tsx` (workspace settings — choose recoveryMode + provision).
- Create: `src/components/RecoveryConfigPanel.test.tsx`.
- Create: `src/components/RecoveryCeremonyDialog.tsx` (enter quorum of shares + reconstruct).
- Create: `src/components/RecoveryCeremonyDialog.test.tsx`.
- Modify: `src/scenarios/registry.tsx` — `recovery-config`, `recovery-ceremony` scenarios.

---

## Conventions

- **`shamir-secret-sharing`** is browser-safe (Uint8Array, GF(256)) — runs in the Tauri webview. NO Node-only deps.
- **Shamir secret bytes:** the split input is the raw 32 bytes of `USK` (for B) or `OSK` (for C). Each share is also raw bytes; **seal each share to its target device's curve25519 pub** via existing `boxSeal` and store as `sealedShare`/`nonce`/`senderPublicKey` (mirrors `UserRecoveryWrap`).
- **Thresholds (defaults per §15.1):** B = 2-of-3, C = 3-of-5; both configurable at provisioning.
- **Reconstruction NEVER happens on the relay.** Relay only **lists** sealed shares (or **issues** a single sealed share back to a designated recipient on the issuer's command).
- **ACL:** B (`RecoveryShare`) — the user owns the shares; a guardian device can list its OWN sealed share and "issue" it to a recovering user. C (`OrgRecoveryShare`) — only workspace admins can provision / list / issue.
- **`K_s → OPK` archiving:** already handled by T3's `postKeyWraps` (it posts a `recipient: "org"` wrap iff `archive.orgRecoveryPublicKey !== null`). T6's job is to **make sure that flag is set** when `recoveryMode === "org-key"`, AND to provision Shamir shares of `OSK` to the workspace admins' devices.
- **Commits:** Conventional Commits; scopes `crypto`/`relay`/`protocol`/`desktop`. No AI co-author trailer.
- **Codex dispatch:** as previous tasks.

---

## Task 1: `@cadre/crypto` — Shamir helpers

**Files:**
- Modify: `packages/crypto/package.json`
- Modify: `packages/crypto/src/index.ts`
- Test: `packages/crypto/src/index.test.ts`

- [ ] **Step 1: Dep + helpers**

Add to `dependencies` (keep alphabetical with existing `ed2curve`, `hash-wasm`, `tweetnacl`):
```
"shamir-secret-sharing": "^0.0.5"
```
Run `pnpm install`.

Append to `index.ts`:
```ts
import { split, combine } from "shamir-secret-sharing";

/** Split a 32-byte secret (b64) into `total` shares, any `threshold` of which can reconstruct. */
export async function splitShares(secretB64: string, threshold: number, total: number): Promise<string[]> {
  const secret = b64decode(secretB64);
  const shares = await split(secret, total, threshold);
  return shares.map((s: Uint8Array) => b64(s));
}

/** Combine ≥ threshold shares (b64) into the original secret (b64). */
export async function combineShares(shareBytesB64: string[]): Promise<string> {
  const shares = shareBytesB64.map((s) => b64decode(s));
  const secret = await combine(shares);
  return b64(secret);
}
```
*(Check the actual library API: `split(secret, totalShares, threshold)` returns `Promise<Uint8Array[]>`; `combine(shares)` returns `Promise<Uint8Array>`. Confirm via the lib's README and TypeScript types.)*

- [ ] **Step 2: Tests**

```ts
describe("Shamir secret sharing", () => {
  it("splits and recombines a 32-byte secret", async () => {
    const secret = generateSymmetricKey();
    const shares = await splitShares(secret, 2, 3);
    expect(shares.length).toBe(3);
    expect(await combineShares([shares[0]!, shares[1]!])).toBe(secret);
    expect(await combineShares([shares[1]!, shares[2]!])).toBe(secret);
    expect(await combineShares([shares[0]!, shares[2]!])).toBe(secret);
  });

  it("does NOT reveal anything from threshold-1 shares (M-of-N security)", async () => {
    const secret = generateSymmetricKey();
    const shares = await splitShares(secret, 3, 5);
    // 2 shares only — should not reconstruct
    await expect(combineShares([shares[0]!, shares[1]!])).rejects.toThrow(); // library throws or returns wrong bytes
  });
});
```
If `combineShares` with fewer shares returns garbage rather than throwing, assert it does NOT equal the original secret (which would be a stronger guarantee but adequate).

Run: `pnpm --filter @cadre/crypto test` → PASS.

- [ ] **Step 3: Commit**
```
git add packages/crypto/package.json packages/crypto/src/index.ts packages/crypto/src/index.test.ts pnpm-lock.yaml
git commit -m "feat(crypto): Shamir secret sharing split/combine helpers"
```

---

## Task 2: Prisma schema + store

**Files:**
- Modify: `packages/relay/prisma/schema.prisma`
- Modify: `packages/relay/src/store.ts` + `src/store-prisma.ts` + `src/store.test.ts`

- [ ] **Step 1: Schema**

```prisma
model RecoveryShare {
  id               String  @id @default(cuid())
  userId           String                            // whose USK this is a share of
  guardianDeviceId String                            // which device holds this share
  threshold        Int
  totalShares      Int
  sealedShare      String                            // box(share -> guardian device curve pub)
  nonce            String
  senderPublicKey  String                            // ed25519 pub of the device that issued/sealed
  createdAt        DateTime @default(now())

  @@index([userId])
  @@index([guardianDeviceId])
}

model OrgRecoveryShare {
  id            String  @id @default(cuid())
  workspaceId   String
  adminDeviceId String
  threshold     Int
  totalShares   Int
  sealedShare   String
  nonce         String
  senderPublicKey String
  createdAt     DateTime @default(now())

  @@index([workspaceId])
  @@index([adminDeviceId])
}
```
Run `pnpm --filter cadre-relay prisma:generate` and `prisma migrate dev --name t6-recovery-shares`.

- [ ] **Step 2: Store row types + interface methods + both impls**

Add row types `RecoveryShareRow`, `OrgRecoveryShareRow`. Interface methods:
```ts
createRecoveryShare(input: { userId, guardianDeviceId, threshold, totalShares, sealedShare, nonce, senderPublicKey }): Promise<RecoveryShareRow>;
listRecoveryShares(userId: string): Promise<RecoveryShareRow[]>;
findRecoveryShareForDevice(userId: string, guardianDeviceId: string): Promise<RecoveryShareRow | null>;
deleteRecoveryShare(id: string): Promise<boolean>;

createOrgRecoveryShare(input: { workspaceId, adminDeviceId, threshold, totalShares, sealedShare, nonce, senderPublicKey }): Promise<OrgRecoveryShareRow>;
listOrgRecoveryShares(workspaceId: string): Promise<OrgRecoveryShareRow[]>;
findOrgRecoveryShareForDevice(workspaceId: string, adminDeviceId: string): Promise<OrgRecoveryShareRow | null>;
deleteOrgRecoveryShare(id: string): Promise<boolean>;
```
Both impls (in-memory + Prisma). Dual-store tests for each method.

Commit:
```
git add packages/relay/prisma/schema.prisma packages/relay/prisma/migrations packages/relay/src/store.ts packages/relay/src/store-prisma.ts packages/relay/src/store.test.ts
git commit -m "feat(relay): store + schema for guardian + org recovery shares"
```

---

## Task 3: Protocol schemas

**Files:** `packages/protocol/src/relay.ts`

Add schemas mirroring `UserRecoveryWrapRow`/`ArchiveKeyWrap`:
```ts
export const RecoveryShareProvisionRequest = z.object({
  userId: z.string().min(1),                            // must equal principal.id
  threshold: z.number().int().min(2),
  totalShares: z.number().int().min(2),
  shares: z.array(z.object({
    guardianDeviceId: z.string().min(1),
    sealedShare: z.string().min(1),
    nonce: z.string().min(1),
    senderPublicKey: z.string().min(1),
  })).min(2),
});
export type RecoveryShareProvisionRequest = z.infer<typeof RecoveryShareProvisionRequest>;

export const RecoveryShareInfo = z.object({
  id: z.string(),
  userId: z.string(),
  guardianDeviceId: z.string(),
  threshold: z.number(),
  totalShares: z.number(),
  sealedShare: z.string(),
  nonce: z.string(),
  senderPublicKey: z.string(),
});
export type RecoveryShareInfo = z.infer<typeof RecoveryShareInfo>;

export const OrgRecoveryProvisionRequest = z.object({
  orgRecoveryPublicKey: z.string().min(1),              // OPK; relay sets on Workspace
  threshold: z.number().int().min(2),
  totalShares: z.number().int().min(2),
  shares: z.array(z.object({
    adminDeviceId: z.string().min(1),
    sealedShare: z.string().min(1),
    nonce: z.string().min(1),
    senderPublicKey: z.string().min(1),
  })).min(2),
});
export type OrgRecoveryProvisionRequest = z.infer<typeof OrgRecoveryProvisionRequest>;

export const OrgRecoveryShareInfo = z.object({
  id: z.string(),
  workspaceId: z.string(),
  adminDeviceId: z.string(),
  threshold: z.number(),
  totalShares: z.number(),
  sealedShare: z.string(),
  nonce: z.string(),
  senderPublicKey: z.string(),
});
export type OrgRecoveryShareInfo = z.infer<typeof OrgRecoveryShareInfo>;
```

Commit:
```
git add packages/protocol/src/relay.ts
git commit -m "feat(protocol): guardian + org recovery share schemas"
```

---

## Task 4: Relay REST — B (guardian shares)

**Files:**
- Create: `packages/relay/src/recovery.routes.ts`
- Create: `packages/relay/src/recovery.routes.test.ts`
- Modify: `packages/relay/src/app.ts` (register)

Endpoints (user bearer; **`principal.id === userId`** on every write):
- `POST /auth/recovery/shares` — provision: drops any existing shares for the caller's userId; inserts new ones from the request body. ACL: caller owns the userId.
- `GET /auth/recovery/shares` — list caller's own shares (used by the recovering user to know who their guardians are).
- `GET /auth/recovery/shares/:userId` — a guardian device requests **the share that's sealed to it**. Auth: caller must be one of `userId`'s guardian device users (i.e., they own a device whose id is in any of `userId`'s `RecoveryShare` rows). Returns 404 if not.
- `DELETE /auth/recovery/shares` — caller clears their own shares (e.g. to re-provision after a guardian change).

Tests (TDD): provision, list, guardian-fetch happy path, guardian-fetch unauthorized (random user), re-provision replaces previous, delete works.

Commit:
```
git add packages/relay/src/recovery.routes.ts packages/relay/src/recovery.routes.test.ts packages/relay/src/app.ts
git commit -m "feat(relay): guardian recovery share REST endpoints (mechanism B)"
```

---

## Task 5: Relay REST — C (org-key shares)

**Files:**
- Create: `packages/relay/src/org-recovery.routes.ts`
- Create: `packages/relay/src/org-recovery.routes.test.ts`
- Modify: `packages/relay/src/app.ts`

Endpoints (user bearer):
- `POST /workspaces/:id/org-recovery` — admin provisions: sets `Workspace.orgRecoveryPublicKey` (calls `updateWorkspaceArchiveSettings({ orgRecoveryPublicKey })`), drops existing `OrgRecoveryShare` rows, inserts the new ones. ACL: caller `effectiveRole ≥ admin`.
- `GET /workspaces/:id/org-recovery/shares` — list shares; admin only.
- `GET /workspaces/:id/org-recovery/shares/me` — return the share sealed to **one of the caller's own admin devices** (caller must own a device that's in any `OrgRecoveryShare.adminDeviceId`).
- `DELETE /workspaces/:id/org-recovery` — clear the org key + shares. Admin only.

When clearing or rotating `OPK`, **note** that existing archives' `org` key wraps continue to point to the OLD `OPK` — this is the §10 revocation deferred to T7. For v1, the docstring on the endpoint says so.

Tests: admin provision; non-admin 403; per-admin GET; clear; cross-workspace 403 (admin in workspace W1 cannot read workspace W2's shares).

Commit:
```
git add packages/relay/src/org-recovery.routes.ts packages/relay/src/org-recovery.routes.test.ts packages/relay/src/app.ts
git commit -m "feat(relay): org-recovery share REST endpoints (mechanism C)"
```

---

## Task 6: Client crypto — Shamir orchestration

**Files:**
- Create: `packages/client/src/crypto/shamir.ts`
- Create: `packages/client/src/crypto/shamir.test.ts`

Functions:
- `buildGuardianShares(uskB64, guardians: { deviceId, publicKey }[], threshold) → RecoveryShareProvisionRequest`. Splits `USK` with `splitShares`, then for each guardian seals its share to that device's curve key (via `boxSeal` + an ephemeral sender keypair — same pattern as the T1 device wrap).
- `buildOrgShares(oskB64, admins: { deviceId, publicKey }[], threshold) → OrgRecoveryProvisionRequest['shares']` (plus the caller passes `orgRecoveryPublicKey` from `generateRecoveryKeyPair()` — reuse the T1 helper).
- `reconstructFromShares(sealedShares: { sealedShare, nonce, senderPublicKey }[], recipientDeviceSecretKeyB64) → secretB64`. For each share: `boxOpen` to recover the raw share bytes, then `combineShares` to reconstruct.

Tests (round-trip): split 3 ways, seal each to a device pubkey, open with each device's secret key, combine 2 of 3 → original USK. Same shape for OSK.

Commit:
```
git add packages/client/src/crypto/shamir.ts packages/client/src/crypto/shamir.test.ts
git commit -m "feat(desktop): client Shamir orchestration (guardians + org-key splits + reconstruct)"
```

---

## Task 7: Client REST wrappers

**Files:**
- Create: `packages/client/src/relay/recovery-shares.ts` + `.test.ts`
- Create: `packages/client/src/relay/org-recovery.ts` + `.test.ts`

Match the existing `relay/recovery.ts` / `relay/archive.ts` style. Functions:
- `provisionGuardianShares(base, token, body)`; `listGuardianShares(base, token)`; `getGuardianShareFor(base, token, userId)`; `deleteGuardianShares(base, token)`.
- `provisionOrgRecovery(base, token, workspaceId, body)`; `listOrgRecoveryShares(base, token, workspaceId)`; `getOrgRecoveryShareForMe(base, token, workspaceId)`; `deleteOrgRecovery(base, token, workspaceId)`.

Commit:
```
git add packages/client/src/relay/recovery-shares.ts packages/client/src/relay/recovery-shares.test.ts packages/client/src/relay/org-recovery.ts packages/client/src/relay/org-recovery.test.ts
git commit -m "feat(desktop): relay REST wrappers for guardian + org recovery"
```

---

## Task 8: GUI — `RecoveryConfigPanel` + `RecoveryCeremonyDialog`

**Files:**
- Create: `packages/client/src/components/RecoveryConfigPanel.tsx` + `.test.tsx`
- Create: `packages/client/src/components/RecoveryCeremonyDialog.tsx` + `.test.tsx`
- Modify: `packages/client/src/scenarios/registry.tsx`

`RecoveryConfigPanel`:
- Section "Workspace recovery": select `recoveryMode` ∈ {`none`, `guardians`, `org-key`}; if `guardians`, list the user's enrolled devices and let them tag any as guardians (with a threshold slider, default 2-of-3); if `org-key`, list workspace admins' devices, let an admin tag admin devices with a threshold (default 3-of-5).
- On submit: build shares with `buildGuardianShares`/`buildOrgShares` and POST.

`RecoveryCeremonyDialog`:
- Two flows.
  - **Guardians:** the recovering user logs in on a NEW device. The dialog calls `getGuardianShareFor` for each of their guardians (each guardian's device responds asynchronously — for v1, the user pastes the sealed shares from each guardian, or — easier — each guardian's daemon/client auto-fetches and forwards). For simplicity, v1 implements **manual paste**: the recovering user shows their public key to each guardian, each guardian copies the sealed share + nonce + sender pub from their device into the dialog. The dialog reconstructs.
  - **Org key:** admin quorum convenes; each admin opens the dialog on their own device, pastes their share into a coordinator's session, coordinator combines.

Keep the UI minimal for v1 (input fields + a "Reconstruct" button); the experience is a one-time ceremony.

Scenario + screenshots + e2e green.

Commit:
```
git add packages/client/src/components/RecoveryConfigPanel.tsx packages/client/src/components/RecoveryConfigPanel.test.tsx packages/client/src/components/RecoveryCeremonyDialog.tsx packages/client/src/components/RecoveryCeremonyDialog.test.tsx packages/client/src/scenarios/registry.tsx
git commit -m "feat(desktop): recovery config + ceremony GUI for mechanisms B and C"
```

---

## Task 9: Phase gate

```
pnpm -r build && pnpm -r typecheck
export DATABASE_URL=$(grep ^DATABASE_URL packages/relay/.env | cut -d= -f2-)
pnpm --filter @cadre/crypto test
pnpm --filter @cadre/protocol test
pnpm --filter cadre-relay test
pnpm --filter @cadre/client test
pnpm --filter cadred test
pnpm --filter @cadre/client test:e2e
```
All green → mark T6 complete; T7 unblocked.

---

## Self-Review

**Spec coverage (§12 T6 scope):** B (guardians) + C (org-key) primitives, REST, store, client crypto + UX. The `K_s → OPK` archive wrap already lands in T3 when `OPK` is present — T6's job is provisioning `OPK` + admin shares (this naturally enables the wrap on subsequent archives without daemon change).

**Library:** `shamir-secret-sharing` (pinned A11) — browser-safe. Confirm the API matches the helper signatures before writing. Round-trip tests cover the M-1 property.

**Halt conditions:** missing `DATABASE_URL` (Prisma migration), `shamir-secret-sharing` lib unavailable (very unlikely — small dep on npm).

**Known limitations (v1, documented):**
- The guardian/org-key ceremony UX is **manual paste** — no live multi-party coordination. A live ceremony is a v2.
- Re-provisioning `OPK` does NOT rotate existing `org` key wraps — T7 handles cryptographic rotation.
- Switching `recoveryMode` does NOT retroactively seal old archives — only newly-created archives use the new mode (spec already locks this as a known trade-off in §3.3 / §10).
