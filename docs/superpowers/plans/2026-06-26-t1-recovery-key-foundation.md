# T1 — Recovery Key Foundation (Mechanism A) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every user an account-level **recovery keypair `(UPK, USK)`** so a session key (added in T2+) can be sealed to `UPK` and recovered later — with `USK` synced across the user's own devices and self-recoverable via a one-time **recovery code** (mechanism A), all without the relay ever holding an openable key.

**Architecture:** The client generates `(UPK, USK)` (nacl `box` curve25519 keypair, via `@cadre/crypto`). It publishes the public `UPK` to the relay, seals `USK` to its own device public key (a per-device *recovery wrap*), and seals `USK` to an Argon2id-derived key from a one-time recovery code (the *code wrap*). The relay stores only ciphertext + the public key. A new device obtains `USK` by an already-provisioned device sealing it a wrap; a user who has lost all devices recovers `USK` via the code wrap. No relay endpoint can decrypt any of this.

**Tech Stack:** TypeScript, `@cadre/crypto` (tweetnacl box/secretbox), **`hash-wasm`** (browser-safe Argon2id — client-side KDF; refines spec A11 which named the server-only `@node-rs/argon2`), Fastify + zod (relay REST), Prisma + the dual `InMemoryRelayStore`/`PrismaRelayStore` (the two-store rule, User System §11.1), React/Tauri client (GUI dev framework for view/test).

**Spec:** `docs/superpowers/specs/2026-06-26-transcript-archival-design.md` §3.1, §3.3 (A), §4 (`User.recoveryPublicKey`/`recoveryCodeWrap`), §12 (T1), §15.

---

## Key model recap (what T1 builds)

- **`(UPK, USK)`** — user recovery keypair. `box` curve25519. Generated client-side. `UPK` → relay (`User.recoveryPublicKey`). `USK` → never to the relay.
- **Code wrap** — `secretbox(USK, Argon2id(recoveryCode))` → `User.recoveryCodeWrap` (JSON `{nonce, ciphertext}`). Enables self-recovery from the printed code.
- **Device recovery wrap** — `box(USK → deviceCurvePub)` per device → new `UserRecoveryWrap` rows. Enables `USK` to reach each of the user's own devices. (NB: device keys are ed25519; convert to curve25519 with `convertPublicKey`/`convertSecretKey` before boxing — both already in `@cadre/crypto`.)

T1 adds **no archive code** — it is the standalone account primitive T2+ seal to.

---

## File Structure

**`packages/crypto/src/`** — add recovery-code KDF + code-wrap helpers (browser-safe).
- Modify: `index.ts` (add `deriveRecoveryKey`, `generateRecoveryCode`, `sealWithRecoveryCode`, `openWithRecoveryCode`).
- Test: `index.test.ts` (extend).
- Modify: `package.json` (add `hash-wasm`).

**`packages/protocol/src/relay.ts`** — recovery request/response zod schemas.

**`packages/relay/`** — schema, store methods (both impls), REST endpoints.
- Modify: `prisma/schema.prisma` (User fields + `UserRecoveryWrap` model).
- Modify: `src/store.ts` (interface + `UserRecoveryWrapRow` type + `InMemoryRelayStore`).
- Modify: `src/store-prisma.ts` (`PrismaRelayStore`).
- Modify: `src/store.test.ts` (dual-store cases via `runStoreSuite`).
- Modify: `src/app.ts` (endpoints) + `src/app.test.ts`.

**`packages/client/src/`** — provisioning, sibling-wrap fulfilment, self-recovery.
- Create: `relay/recovery.ts` (REST wrapper) + `relay/recovery.test.ts`.
- Create: `crypto/recovery.ts` (client orchestration: generate/provision/recover) + test.
- Modify: a login/enrollment surface (`components/LoginPanel.tsx`) to provision on first login and show the code once; add a recovery scenario to `scenarios/registry.tsx`.

---

## Conventions (read before coding)

- **Two-store rule:** every new `RelayStore` method goes in the interface in `store.ts` **and both** `InMemoryRelayStore` (same file) and `PrismaRelayStore` (`store-prisma.ts`); add cases to `runStoreSuite` in `store.test.ts` — they run against both automatically.
- **Relay route pattern:** `const principal = await readUserPrincipal(request, deps.auth); if (principal === null) return sendUnauthorized(reply);` then `const parsed = X.safeParse(request.body); if (!parsed.success) return reply.code(400).send(BAD_REQUEST);`.
- **Crypto is browser-safe:** no `node:crypto`, no `Buffer`. Use the `b64`/`b64decode`/`utf8ToBytes` helpers already in `@cadre/crypto`.
- **Commits:** Conventional Commits; scopes `crypto`/`protocol`/`relay`/`desktop`. No AI co-author trailers. Commit after each task's tests pass.
- **Codex dispatch (per CLAUDE.md):** each task below is dispatched to `mcp__codex__codex` (`model: gpt-5.5`, `sandbox: danger-full-access`, `approval-policy: never`, `cwd` = repo root), then gets the two-stage Claude review before commit.
- **Run commands from repo root** (pnpm workspace).

---

## Task 1: Recovery-code crypto helpers (`@cadre/crypto`)

**Files:**
- Modify: `packages/crypto/package.json` (add dependency `"hash-wasm": "^4.11.0"`)
- Modify: `packages/crypto/src/index.ts`
- Test: `packages/crypto/src/index.test.ts`

- [ ] **Step 1: Add the dependency**

Edit `packages/crypto/package.json` `dependencies` to add (keep alphabetical with existing `ed2curve`, `tweetnacl`):
```json
"hash-wasm": "^4.11.0"
```
Run: `pnpm install` (from repo root). Expected: lockfile updates, `hash-wasm` resolved.

- [ ] **Step 2: Write failing tests**

Append to `packages/crypto/src/index.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import {
  generateRecoveryCode,
  deriveRecoveryKey,
  sealWithRecoveryCode,
  openWithRecoveryCode,
  generateSymmetricKey,
} from "./index.js";

describe("recovery code KDF", () => {
  it("generates a code that is grouped, uppercase, base32-ish", () => {
    const code = generateRecoveryCode();
    expect(code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    expect(generateRecoveryCode()).not.toEqual(code); // random
  });

  it("derives a stable 32-byte key from (code, salt)", async () => {
    const salt = "c2FsdHNhbHRzYWx0c2E="; // 16 bytes b64
    const k1 = await deriveRecoveryKey("ABCD-EFGH-JKLM-NPQR", salt);
    const k2 = await deriveRecoveryKey("ABCD-EFGH-JKLM-NPQR", salt);
    expect(k1).toEqual(k2);
    expect(k1).not.toEqual(await deriveRecoveryKey("ABCD-EFGH-JKLM-NPQS", salt));
  });

  it("round-trips a secret through the code wrap", async () => {
    const usk = generateSymmetricKey(); // stand-in 32-byte secret (b64)
    const code = generateRecoveryCode();
    const wrap = await sealWithRecoveryCode(usk, code);
    expect(wrap.salt).toBeTruthy();
    expect(wrap.nonce).toBeTruthy();
    expect(wrap.ciphertext).toBeTruthy();
    expect(await openWithRecoveryCode(wrap, code)).toEqual(usk);
    expect(await openWithRecoveryCode(wrap, generateRecoveryCode())).toBeNull(); // wrong code
  });
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `pnpm --filter @cadre/crypto test`
Expected: FAIL — `generateRecoveryCode`/`deriveRecoveryKey`/`sealWithRecoveryCode`/`openWithRecoveryCode` not exported.

- [ ] **Step 4: Implement the helpers**

Append to `packages/crypto/src/index.ts`:
```ts
import { argon2id } from "hash-wasm";

const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no ambiguous 0/O/1/I/L
const RECOVERY_GROUPS = 4;
const RECOVERY_GROUP_LEN = 4;

/** A self-recovery code wrap: secretbox(secret, Argon2id(code, salt)). All b64. */
export interface RecoveryCodeWrap {
  salt: string;
  nonce: string;
  ciphertext: string;
}

/** A printable one-time recovery code, e.g. "ABCD-EFGH-JKLM-NPQR". */
export function generateRecoveryCode(): string {
  const need = RECOVERY_GROUPS * RECOVERY_GROUP_LEN;
  const bytes = nacl.randomBytes(need);
  let out = "";
  for (let i = 0; i < need; i += 1) {
    if (i > 0 && i % RECOVERY_GROUP_LEN === 0) out += "-";
    out += RECOVERY_ALPHABET[bytes[i]! % RECOVERY_ALPHABET.length];
  }
  return out;
}

/** Argon2id(code, salt) -> 32-byte secretbox key (b64). Salt is b64-encoded bytes. */
export async function deriveRecoveryKey(code: string, saltB64: string): Promise<string> {
  const hash = await argon2id({
    password: code.replace(/-/g, ""),
    salt: b64decode(saltB64),
    parallelism: 1,
    iterations: 3,
    memorySize: 65536, // 64 MiB
    hashLength: nacl.secretbox.keyLength, // 32
    outputType: "binary",
  });
  return b64(hash);
}

/** Seal a b64 secret under a freshly-salted recovery-code-derived key. */
export async function sealWithRecoveryCode(secretB64: string, code: string): Promise<RecoveryCodeWrap> {
  const saltB64 = b64(nacl.randomBytes(16));
  const key = await deriveRecoveryKey(code, saltB64);
  const sealed = secretboxSeal(secretB64, key);
  return { salt: saltB64, nonce: sealed.nonce, ciphertext: sealed.ciphertext };
}

/** Recover the b64 secret from a code wrap, or null if the code is wrong. */
export async function openWithRecoveryCode(wrap: RecoveryCodeWrap, code: string): Promise<string | null> {
  const key = await deriveRecoveryKey(code, wrap.salt);
  return secretboxOpen({ nonce: wrap.nonce, ciphertext: wrap.ciphertext }, key);
}
```
(NB: `secretboxSeal` returns a b64 `ciphertext` of the *secret bytes*; since `secretB64` is itself b64 text, `secretboxSeal` will utf8-encode that text — round-trips correctly because `openWithRecoveryCode` returns the same b64 string. The stored secret is `USK` as a b64 string.)

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm --filter @cadre/crypto test`
Expected: PASS. Also `pnpm --filter @cadre/crypto typecheck`.

- [ ] **Step 6: Commit**

```bash
git add packages/crypto/src/index.ts packages/crypto/src/index.test.ts packages/crypto/package.json pnpm-lock.yaml
git commit -m "feat(crypto): recovery-code KDF + code-wrap helpers"
```

---

## Task 2: Prisma schema — `User` recovery fields + `UserRecoveryWrap`

**Files:**
- Modify: `packages/relay/prisma/schema.prisma`

- [ ] **Step 1: Add fields + model**

In `model User { ... }` add:
```prisma
  recoveryPublicKey String?
  recoveryCodeWrap  String?   // JSON {salt,nonce,ciphertext} — relay can't open
  recoveryWraps     UserRecoveryWrap[]
```
Add a new model:
```prisma
model UserRecoveryWrap {
  userId          String
  user            User     @relation(fields: [userId], references: [id])
  deviceId        String
  boxed           String   // box(USK -> device curve pub)
  nonce           String
  senderPublicKey String   // ed25519 pub of the device that sealed it
  createdAt       DateTime @default(now())

  @@id([userId, deviceId])
  @@index([userId])
}
```

- [ ] **Step 2: Generate client + migration**

Run: `pnpm --filter cadre-relay prisma:generate`
Run: `pnpm --filter cadre-relay exec prisma migrate dev --name t1-recovery-keys`
Expected: migration created under `packages/relay/prisma/migrations/`, client regenerated.
**Halt condition:** if no `DATABASE_URL`, stop and report (external blocker per §15).

- [ ] **Step 3: Commit**

```bash
git add packages/relay/prisma/schema.prisma packages/relay/prisma/migrations
git commit -m "feat(relay): schema for user recovery key + per-device wraps"
```

---

## Task 3: Store row type + interface methods

**Files:**
- Modify: `packages/relay/src/store.ts`

- [ ] **Step 1: Add the row type**

After `DeviceRow` in `store.ts`, add:
```ts
export type UserRecoveryWrapRow = {
  userId: string;
  deviceId: string;
  boxed: string;
  nonce: string;
  senderPublicKey: string;
  createdAt: number;
};
```

- [ ] **Step 2: Add interface methods**

In `interface RelayStore`, after the device methods (`revokeDevice(...)`), add:
```ts
  setUserRecoveryKey(input: { userId: string; recoveryPublicKey: string; recoveryCodeWrap: string }): Promise<UserRow | null>;
  getUserRecoveryKey(userId: string): Promise<{ recoveryPublicKey: string; recoveryCodeWrap: string } | null>;
  upsertUserRecoveryWrap(input: { userId: string; deviceId: string; boxed: string; nonce: string; senderPublicKey: string }): Promise<UserRecoveryWrapRow>;
  findUserRecoveryWrap(userId: string, deviceId: string): Promise<UserRecoveryWrapRow | null>;
  listUserRecoveryWraps(userId: string): Promise<UserRecoveryWrapRow[]>;
```

- [ ] **Step 3: Typecheck (expected to fail until Tasks 4–5)**

Run: `pnpm --filter cadre-relay typecheck`
Expected: FAIL — `InMemoryRelayStore`/`PrismaRelayStore` do not yet implement the new methods. (Proceed to Task 4.)

*(No commit yet — interface + impls land together in Task 5's commit to keep the tree compiling.)*

---

## Task 4: `InMemoryRelayStore` implementation

**Files:**
- Modify: `packages/relay/src/store.ts`

- [ ] **Step 1: Add storage + UserRow fields handling**

In `InMemoryRelayStore`, add a map near the other private maps:
```ts
  private readonly recoveryWraps = new Map<string, UserRecoveryWrapRow>();
```
Add a key helper near `shareKey`:
```ts
  private static recoveryWrapKey(userId: string, deviceId: string): string {
    return `${userId}\0${deviceId}`;
  }
```
Note `UserRow` already permits arbitrary fields; store recovery fields directly on the in-memory user object.

- [ ] **Step 2: Implement the methods**

Add to `InMemoryRelayStore`:
```ts
  async setUserRecoveryKey(input: { userId: string; recoveryPublicKey: string; recoveryCodeWrap: string }): Promise<UserRow | null> {
    const user = this.users.get(input.userId) as (UserRow & { recoveryPublicKey?: string; recoveryCodeWrap?: string }) | undefined;
    if (!user) return null;
    user.recoveryPublicKey = input.recoveryPublicKey;
    user.recoveryCodeWrap = input.recoveryCodeWrap;
    return this.copyUser(user);
  }

  async getUserRecoveryKey(userId: string): Promise<{ recoveryPublicKey: string; recoveryCodeWrap: string } | null> {
    const user = this.users.get(userId) as (UserRow & { recoveryPublicKey?: string; recoveryCodeWrap?: string }) | undefined;
    if (!user || user.recoveryPublicKey === undefined || user.recoveryCodeWrap === undefined) return null;
    return { recoveryPublicKey: user.recoveryPublicKey, recoveryCodeWrap: user.recoveryCodeWrap };
  }

  async upsertUserRecoveryWrap(input: { userId: string; deviceId: string; boxed: string; nonce: string; senderPublicKey: string }): Promise<UserRecoveryWrapRow> {
    const key = InMemoryRelayStore.recoveryWrapKey(input.userId, input.deviceId);
    const existing = this.recoveryWraps.get(key);
    const row: UserRecoveryWrapRow = existing
      ? { ...existing, boxed: input.boxed, nonce: input.nonce, senderPublicKey: input.senderPublicKey }
      : { ...input, createdAt: Date.now() };
    this.recoveryWraps.set(key, row);
    return { ...row };
  }

  async findUserRecoveryWrap(userId: string, deviceId: string): Promise<UserRecoveryWrapRow | null> {
    const row = this.recoveryWraps.get(InMemoryRelayStore.recoveryWrapKey(userId, deviceId));
    return row ? { ...row } : null;
  }

  async listUserRecoveryWraps(userId: string): Promise<UserRecoveryWrapRow[]> {
    return [...this.recoveryWraps.values()].filter((r) => r.userId === userId).map((r) => ({ ...r }));
  }
```

- [ ] **Step 3: Ensure `copyUser` preserves recovery fields**

`copyUser` does `{ ...user }`, which already carries `recoveryPublicKey`/`recoveryCodeWrap`. No change needed. (Verify visually.)

*(No commit — continues into Task 5.)*

---

## Task 5: `PrismaRelayStore` implementation + dual-store tests

**Files:**
- Modify: `packages/relay/src/store-prisma.ts`
- Modify: `packages/relay/src/store.test.ts`

- [ ] **Step 1: Write the failing dual-store tests**

In `packages/relay/src/store.test.ts`, inside `runStoreSuite`'s `describe("RelayStore account methods", ...)`, add:
```ts
    it("sets and gets a user recovery key", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({ email: "r@e.co", passwordHash: "h", displayName: "R" });
      expect(await store.getUserRecoveryKey(user.id)).toBeNull();
      const updated = await store.setUserRecoveryKey({ userId: user.id, recoveryPublicKey: "UPK", recoveryCodeWrap: '{"salt":"s","nonce":"n","ciphertext":"c"}' });
      expect(updated).toMatchObject({ id: user.id });
      expect(await store.getUserRecoveryKey(user.id)).toEqual({ recoveryPublicKey: "UPK", recoveryCodeWrap: '{"salt":"s","nonce":"n","ciphertext":"c"}' });
      expect(await store.setUserRecoveryKey({ userId: "missing", recoveryPublicKey: "x", recoveryCodeWrap: "y" })).toBeNull();
    });

    it("upserts, finds, and lists per-device recovery wraps", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({ email: "w@e.co", passwordHash: "h", displayName: "W" });
      const d1 = await store.createDevice({ userId: user.id, publicKey: "pk1", kind: "desktop", name: "D1" });
      const d2 = await store.createDevice({ userId: user.id, publicKey: "pk2", kind: "cli", name: "D2" });
      await store.upsertUserRecoveryWrap({ userId: user.id, deviceId: d1.id, boxed: "b1", nonce: "n1", senderPublicKey: "s1" });
      await store.upsertUserRecoveryWrap({ userId: user.id, deviceId: d2.id, boxed: "b2", nonce: "n2", senderPublicKey: "s2" });
      expect(await store.findUserRecoveryWrap(user.id, d1.id)).toMatchObject({ deviceId: d1.id, boxed: "b1" });
      expect(await store.findUserRecoveryWrap(user.id, "missing")).toBeNull();
      // upsert overwrites
      await store.upsertUserRecoveryWrap({ userId: user.id, deviceId: d1.id, boxed: "b1b", nonce: "n1b", senderPublicKey: "s1b" });
      expect(await store.findUserRecoveryWrap(user.id, d1.id)).toMatchObject({ boxed: "b1b" });
      expect((await store.listUserRecoveryWraps(user.id)).map((r) => r.deviceId).sort()).toEqual([d1.id, d2.id].sort());
    });
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test -- store.test`
Expected: FAIL for the Prisma store (methods missing) — and for in-memory only if Task 4 incomplete.

- [ ] **Step 3: Implement in `PrismaRelayStore`**

Add a converter near `toDevice` in `store-prisma.ts`:
```ts
type PrismaUserRecoveryWrapRow = { userId: string; deviceId: string; boxed: string; nonce: string; senderPublicKey: string; createdAt: Date };
function toUserRecoveryWrap(row: PrismaUserRecoveryWrapRow): UserRecoveryWrapRow {
  return { userId: row.userId, deviceId: row.deviceId, boxed: row.boxed, nonce: row.nonce, senderPublicKey: row.senderPublicKey, createdAt: row.createdAt.getTime() };
}
```
Add `UserRecoveryWrapRow` to the type import from `./store.js`. Then add methods to the class:
```ts
  async setUserRecoveryKey(input: { userId: string; recoveryPublicKey: string; recoveryCodeWrap: string }): Promise<UserRow | null> {
    const result = await this.prisma.user.updateMany({
      where: { id: input.userId },
      data: { recoveryPublicKey: input.recoveryPublicKey, recoveryCodeWrap: input.recoveryCodeWrap },
    });
    if (result.count === 0) return null;
    return await this.findUserById(input.userId);
  }

  async getUserRecoveryKey(userId: string): Promise<{ recoveryPublicKey: string; recoveryCodeWrap: string } | null> {
    const row = await this.prisma.user.findUnique({ where: { id: userId }, select: { recoveryPublicKey: true, recoveryCodeWrap: true } });
    if (!row || row.recoveryPublicKey === null || row.recoveryCodeWrap === null) return null;
    return { recoveryPublicKey: row.recoveryPublicKey, recoveryCodeWrap: row.recoveryCodeWrap };
  }

  async upsertUserRecoveryWrap(input: { userId: string; deviceId: string; boxed: string; nonce: string; senderPublicKey: string }): Promise<UserRecoveryWrapRow> {
    return toUserRecoveryWrap(await this.prisma.userRecoveryWrap.upsert({
      where: { userId_deviceId: { userId: input.userId, deviceId: input.deviceId } },
      create: input,
      update: { boxed: input.boxed, nonce: input.nonce, senderPublicKey: input.senderPublicKey },
    }));
  }

  async findUserRecoveryWrap(userId: string, deviceId: string): Promise<UserRecoveryWrapRow | null> {
    const row = await this.prisma.userRecoveryWrap.findUnique({ where: { userId_deviceId: { userId, deviceId } } });
    return row ? toUserRecoveryWrap(row) : null;
  }

  async listUserRecoveryWraps(userId: string): Promise<UserRecoveryWrapRow[]> {
    return (await this.prisma.userRecoveryWrap.findMany({ where: { userId } })).map(toUserRecoveryWrap);
  }
```
Also extend the `PrismaUserRow` type + `toUser` in `store-prisma.ts` to carry the new nullable fields onto `UserRow` (so `findUserById` returns them):
```ts
// in PrismaUserRow add:  recoveryPublicKey: string | null; recoveryCodeWrap: string | null;
// in toUser add:
if (user.recoveryPublicKey !== null) row.recoveryPublicKey = user.recoveryPublicKey;
if (user.recoveryCodeWrap !== null) row.recoveryCodeWrap = user.recoveryCodeWrap;
```
And add the optional fields to `UserRow` in `store.ts`:
```ts
  recoveryPublicKey?: string;
  recoveryCodeWrap?: string;
```

- [ ] **Step 4: Run tests (both stores) + typecheck**

Run: `pnpm --filter cadre-relay test -- store.test`
Expected: PASS for in-memory and Prisma.
Run: `pnpm --filter cadre-relay typecheck` → clean.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/store.ts packages/relay/src/store-prisma.ts packages/relay/src/store.test.ts
git commit -m "feat(relay): store methods for user recovery key + per-device wraps"
```

---

## Task 6: Protocol schemas (`@cadre/protocol`)

**Files:**
- Modify: `packages/protocol/src/relay.ts`

- [ ] **Step 1: Add schemas**

After the `// ---- device auth flow (U4) ----` block, add a new section:
```ts
// ---- recovery key (T1, mechanism A) ----
export const RecoveryWrapEntry = z.object({
  deviceId: z.string().min(1),
  boxed: z.string().min(1),
  nonce: z.string().min(1),
  senderPublicKey: z.string().min(1),
});
export type RecoveryWrapEntry = z.infer<typeof RecoveryWrapEntry>;

export const RecoveryProvisionRequest = z.object({
  recoveryPublicKey: z.string().min(1),
  recoveryCodeWrap: z.string().min(1), // JSON {salt,nonce,ciphertext}
  deviceWraps: z.array(RecoveryWrapEntry).default([]),
});
export type RecoveryProvisionRequest = z.infer<typeof RecoveryProvisionRequest>;

export const RecoveryStatusResponse = z.object({
  provisioned: z.boolean(),
  recoveryPublicKey: z.string().nullable(),
  devicesMissingWrap: z.array(z.string()), // deviceIds of this user's active devices with no wrap yet
});
export type RecoveryStatusResponse = z.infer<typeof RecoveryStatusResponse>;

export const RecoveryWrapPostRequest = RecoveryWrapEntry; // an existing device fulfils a sibling
export type RecoveryWrapPostRequest = z.infer<typeof RecoveryWrapPostRequest>;

export const RecoveryWrapResponse = z.object({
  recoveryPublicKey: z.string(),
  boxed: z.string(),
  nonce: z.string(),
  senderPublicKey: z.string(),
});
export type RecoveryWrapResponse = z.infer<typeof RecoveryWrapResponse>;

export const RecoveryCodeWrapResponse = z.object({
  recoveryPublicKey: z.string(),
  recoveryCodeWrap: z.string(), // JSON {salt,nonce,ciphertext}
});
export type RecoveryCodeWrapResponse = z.infer<typeof RecoveryCodeWrapResponse>;
```

- [ ] **Step 2: Typecheck + build**

Run: `pnpm --filter @cadre/protocol typecheck` → clean.
(If the package has a barrel `index.ts` that re-exports `relay.ts`, no change needed — confirm `export * from "./relay.js"` exists; it does.)

- [ ] **Step 3: Commit**

```bash
git add packages/protocol/src/relay.ts
git commit -m "feat(protocol): recovery-key provision/wrap/status schemas"
```

---

## Task 7: Relay REST endpoints

**Files:**
- Modify: `packages/relay/src/app.ts`
- Test: `packages/relay/src/app.test.ts`

Endpoints (all bearer-`user`):
- `POST /auth/recovery/provision` — set `UPK` + code wrap + initial device wraps. Rejected if already provisioned (set-once).
- `GET /auth/recovery/status` — `{ provisioned, recoveryPublicKey, devicesMissingWrap }`.
- `GET /auth/recovery/wrap/:deviceId` — the device's `box(USK→device)` + `UPK`, or 404.
- `POST /auth/recovery/wrap` — an existing device fulfils a sibling device's wrap.
- `GET /auth/recovery/code-wrap` — `{ recoveryPublicKey, recoveryCodeWrap }` for self-recovery.

- [ ] **Step 1: Write failing endpoint tests**

Add to `packages/relay/src/app.test.ts` (follow the file's existing `buildApp` + `app.inject` + bearer-token helpers; reuse whatever helper issues a user token — e.g. registering/logging in, or `deps.auth.issueToken({kind:"user",id})`):
```ts
describe("recovery key endpoints", () => {
  it("provisions once, reports status, serves code-wrap", async () => {
    const { app, store, auth } = await buildTestApp(); // existing harness
    const user = await store.createUserWithPassword({ email: "rk@e.co", passwordHash: "h", displayName: "RK" });
    const token = await auth.issueToken({ kind: "user", id: user.id });
    const dev = await store.createDevice({ userId: user.id, publicKey: "edpk", kind: "desktop", name: "D" });

    const provision = await app.inject({
      method: "POST", url: "/auth/recovery/provision",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        recoveryPublicKey: "UPK",
        recoveryCodeWrap: '{"salt":"s","nonce":"n","ciphertext":"c"}',
        deviceWraps: [{ deviceId: dev.id, boxed: "b", nonce: "n", senderPublicKey: "edpk" }],
      },
    });
    expect(provision.statusCode).toBe(200);

    const status = await app.inject({ method: "GET", url: "/auth/recovery/status", headers: { authorization: `Bearer ${token}` } });
    expect(status.json()).toMatchObject({ provisioned: true, recoveryPublicKey: "UPK", devicesMissingWrap: [] });

    const reprovision = await app.inject({
      method: "POST", url: "/auth/recovery/provision",
      headers: { authorization: `Bearer ${token}` },
      payload: { recoveryPublicKey: "UPK2", recoveryCodeWrap: "x", deviceWraps: [] },
    });
    expect(reprovision.statusCode).toBe(409);

    const codeWrap = await app.inject({ method: "GET", url: "/auth/recovery/code-wrap", headers: { authorization: `Bearer ${token}` } });
    expect(codeWrap.json()).toMatchObject({ recoveryPublicKey: "UPK", recoveryCodeWrap: '{"salt":"s","nonce":"n","ciphertext":"c"}' });
  });

  it("reports a sibling device missing its wrap, then fulfils it", async () => {
    const { app, store, auth } = await buildTestApp();
    const user = await store.createUserWithPassword({ email: "sib@e.co", passwordHash: "h", displayName: "S" });
    const token = await auth.issueToken({ kind: "user", id: user.id });
    const d1 = await store.createDevice({ userId: user.id, publicKey: "ed1", kind: "desktop", name: "D1" });
    const d2 = await store.createDevice({ userId: user.id, publicKey: "ed2", kind: "cli", name: "D2" });
    await app.inject({ method: "POST", url: "/auth/recovery/provision", headers: { authorization: `Bearer ${token}` },
      payload: { recoveryPublicKey: "UPK", recoveryCodeWrap: "w", deviceWraps: [{ deviceId: d1.id, boxed: "b1", nonce: "n1", senderPublicKey: "ed1" }] } });

    const status = await app.inject({ method: "GET", url: "/auth/recovery/status", headers: { authorization: `Bearer ${token}` } });
    expect(status.json().devicesMissingWrap).toEqual([d2.id]);

    const fulfil = await app.inject({ method: "POST", url: "/auth/recovery/wrap", headers: { authorization: `Bearer ${token}` },
      payload: { deviceId: d2.id, boxed: "b2", nonce: "n2", senderPublicKey: "ed1" } });
    expect(fulfil.statusCode).toBe(200);

    const wrap = await app.inject({ method: "GET", url: `/auth/recovery/wrap/${d2.id}`, headers: { authorization: `Bearer ${token}` } });
    expect(wrap.json()).toMatchObject({ recoveryPublicKey: "UPK", boxed: "b2", nonce: "n2", senderPublicKey: "ed1" });
  });

  it("401s without a user bearer token", async () => {
    const { app } = await buildTestApp();
    expect((await app.inject({ method: "GET", url: "/auth/recovery/status" })).statusCode).toBe(401);
  });
});
```
*(If `buildTestApp` doesn't exist, factor the existing per-test app construction in `app.test.ts` into one — match the file's current style; do not invent new deps.)*

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test -- app.test`
Expected: FAIL — routes 404.

- [ ] **Step 3: Implement the endpoints**

Add the protocol imports to `app.ts`'s `@cadre/protocol` import block:
```ts
  RecoveryProvisionRequest,
  RecoveryWrapPostRequest,
```
Add an error const near the others:
```ts
const ALREADY_PROVISIONED = { error: "recovery already provisioned" } as const;
const NOT_FOUND = { error: "not found" } as const;
```
Add the routes (place them after the `/auth/devices` routes):
```ts
  app.post("/auth/recovery/provision", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const parsed = RecoveryProvisionRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);

    if ((await deps.store.getUserRecoveryKey(principal.id)) !== null) {
      return reply.code(409).send(ALREADY_PROVISIONED);
    }
    const ownDevices = new Set((await deps.store.listDevices(principal.id)).map((d) => d.id));
    await deps.store.setUserRecoveryKey({
      userId: principal.id,
      recoveryPublicKey: parsed.data.recoveryPublicKey,
      recoveryCodeWrap: parsed.data.recoveryCodeWrap,
    });
    for (const w of parsed.data.deviceWraps) {
      if (!ownDevices.has(w.deviceId)) continue; // only wrap own devices
      await deps.store.upsertUserRecoveryWrap({ userId: principal.id, ...w });
    }
    return { ok: true };
  });

  app.get("/auth/recovery/status", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const key = await deps.store.getUserRecoveryKey(principal.id);
    const devices = (await deps.store.listDevices(principal.id)).filter((d) => d.revokedAt === undefined);
    const wraps = new Set((await deps.store.listUserRecoveryWraps(principal.id)).map((w) => w.deviceId));
    return {
      provisioned: key !== null,
      recoveryPublicKey: key?.recoveryPublicKey ?? null,
      devicesMissingWrap: key === null ? [] : devices.filter((d) => !wraps.has(d.id)).map((d) => d.id),
    };
  });

  app.get("/auth/recovery/wrap/:deviceId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { deviceId } = request.params as { deviceId: string };
    const key = await deps.store.getUserRecoveryKey(principal.id);
    const wrap = await deps.store.findUserRecoveryWrap(principal.id, deviceId);
    if (key === null || wrap === null) return reply.code(404).send(NOT_FOUND);
    return { recoveryPublicKey: key.recoveryPublicKey, boxed: wrap.boxed, nonce: wrap.nonce, senderPublicKey: wrap.senderPublicKey };
  });

  app.post("/auth/recovery/wrap", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const parsed = RecoveryWrapPostRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const ownDevices = new Set((await deps.store.listDevices(principal.id)).map((d) => d.id));
    if (!ownDevices.has(parsed.data.deviceId)) return reply.code(400).send(BAD_REQUEST);
    await deps.store.upsertUserRecoveryWrap({ userId: principal.id, ...parsed.data });
    return { ok: true };
  });

  app.get("/auth/recovery/code-wrap", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const key = await deps.store.getUserRecoveryKey(principal.id);
    if (key === null) return reply.code(404).send(NOT_FOUND);
    return key;
  });
```

- [ ] **Step 4: Run tests + typecheck**

Run: `pnpm --filter cadre-relay test -- app.test` → PASS.
Run: `pnpm --filter cadre-relay typecheck` → clean.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/app.ts packages/relay/src/app.test.ts
git commit -m "feat(relay): recovery key provision/status/wrap/code-wrap endpoints"
```

---

## Task 8: Client REST wrapper (`relay/recovery.ts`)

**Files:**
- Create: `packages/client/src/relay/recovery.ts`
- Test: `packages/client/src/relay/recovery.test.ts`

Follow the existing `packages/client/src/relay/shares.ts` pattern (bearer via the same auth helper, `fetch` against the relay base URL, typed with `@cadre/protocol`).

- [ ] **Step 1: Write failing tests**

Create `packages/client/src/relay/recovery.test.ts` mirroring `relay/shares.test.ts` (mock `fetch`), asserting each function calls the right method/URL/body and parses the response. Cover: `provisionRecovery`, `getRecoveryStatus`, `getRecoveryWrap`, `postRecoveryWrap`, `getRecoveryCodeWrap`.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @cadre/client test -- relay/recovery`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement**

Create `packages/client/src/relay/recovery.ts` with one function per endpoint, e.g.:
```ts
import type { RecoveryProvisionRequest, RecoveryStatusResponse, RecoveryWrapResponse, RecoveryCodeWrapResponse, RecoveryWrapEntry } from "@cadre/protocol";
// reuse the project's existing authed-fetch helper (see relay/shares.ts for the exact import + base-url + bearer pattern)

export async function provisionRecovery(base: string, token: string, body: RecoveryProvisionRequest): Promise<void> { /* POST /auth/recovery/provision */ }
export async function getRecoveryStatus(base: string, token: string): Promise<RecoveryStatusResponse> { /* GET /auth/recovery/status */ }
export async function getRecoveryWrap(base: string, token: string, deviceId: string): Promise<RecoveryWrapResponse | null> { /* GET .../wrap/:id, null on 404 */ }
export async function postRecoveryWrap(base: string, token: string, wrap: RecoveryWrapEntry): Promise<void> { /* POST /auth/recovery/wrap */ }
export async function getRecoveryCodeWrap(base: string, token: string): Promise<RecoveryCodeWrapResponse | null> { /* GET .../code-wrap, null on 404 */ }
```
Match `shares.ts` exactly for the fetch/error-handling shape.

- [ ] **Step 4: Run tests + typecheck** → PASS / clean.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/relay/recovery.ts packages/client/src/relay/recovery.test.ts
git commit -m "feat(desktop): relay client wrapper for recovery-key endpoints"
```

---

## Task 9: Client recovery orchestration (`crypto/recovery.ts`)

**Files:**
- Create: `packages/client/src/crypto/recovery.ts`
- Test: `packages/client/src/crypto/recovery.test.ts`

This module owns the client-side crypto choreography (pure functions, no React) so it is unit-testable without the relay.

- [ ] **Step 1: Write failing tests**

Create `packages/client/src/crypto/recovery.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { generateSigningKeyPair, convertPublicKey, b64decode } from "@cadre/crypto";
import { buildProvisioning, recoverUskFromCode, sealUskForDevice, openUskFromDeviceWrap } from "./recovery.js";

describe("client recovery orchestration", () => {
  it("builds provisioning material that round-trips via code and via device wrap", async () => {
    const device = generateSigningKeyPair(); // ed25519 device keypair (b64)
    const { recoveryPublicKey, recoveryCodeWrap, deviceWrap, recoveryCode, usk } =
      await buildProvisioning({ deviceId: "dev1", devicePublicKey: device.publicKey, deviceSecretKey: device.secretKey });

    // self-recovery via code
    expect(await recoverUskFromCode({ recoveryCodeWrap }, recoveryCode)).toEqual(usk);

    // device-wrap recovery
    const recovered = openUskFromDeviceWrap(
      { boxed: deviceWrap.boxed, nonce: deviceWrap.nonce, senderPublicKey: recoveryPublicKey },
      device.secretKey,
    );
    expect(recovered).toEqual(usk);
  });

  it("an existing device can seal USK to a sibling device", async () => {
    const a = generateSigningKeyPair();
    const b = generateSigningKeyPair();
    const { usk, recoverySecretKey } = await buildProvisioning({ deviceId: "a", devicePublicKey: a.publicKey, deviceSecretKey: a.secretKey });
    const wrap = sealUskForDevice(usk, recoverySecretKey, "b", b.publicKey);
    expect(openUskFromDeviceWrap({ boxed: wrap.boxed, nonce: wrap.nonce, senderPublicKey: /* UPK */ wrap.senderPublicKey }, b.secretKey)).toEqual(usk);
  });
});
```

- [ ] **Step 2: Run to verify failure** → FAIL (module missing).

- [ ] **Step 3: Implement**

Create `packages/client/src/crypto/recovery.ts`:
```ts
import {
  generateSymmetricKey, generateSigningKeyPair, convertPublicKey, convertSecretKey,
  boxSeal, boxOpen, generateRecoveryCode, sealWithRecoveryCode, openWithRecoveryCode,
  type RecoveryCodeWrap,
} from "@cadre/crypto";
import type { RecoveryWrapEntry } from "@cadre/protocol";

// The recovery keypair is a curve25519 box keypair. We generate an ed25519 pair
// and convert, so UPK can be published like any other key and device keys (also
// ed25519) convert the same way when boxing.
function generateRecoveryKeyPair(): { recoveryPublicKey: string; recoverySecretKey: string } {
  const ed = generateSigningKeyPair();
  return { recoveryPublicKey: ed.publicKey, recoverySecretKey: ed.secretKey };
}

/** Seal USK (b64) to a device's ed25519 public key, from the recovery keypair. */
export function sealUskForDevice(uskB64: string, recoverySecretKeyEdB64: string, deviceId: string, devicePublicKeyEdB64: string): RecoveryWrapEntry {
  const recipientCurve = convertPublicKey(devicePublicKeyEdB64);
  if (recipientCurve === null) throw new Error("invalid device public key");
  const senderCurveSecret = convertSecretKey(recoverySecretKeyEdB64);
  const sealed = boxSeal(uskB64, recipientCurve, senderCurveSecret);
  // senderPublicKey is the recovery PUBLIC key (ed25519) the device converts to verify the box sender.
  return { deviceId, boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: edPubFromSecret(recoverySecretKeyEdB64) };
}

// helper: derive ed25519 public key from an ed25519 secret key (last 32 bytes are the pub in nacl)
function edPubFromSecret(secretKeyEdB64: string): string {
  // nacl sign secretKey is 64 bytes: [seed||pub]; pub is the trailing 32 bytes.
  const sk = b64decodeLocal(secretKeyEdB64);
  return b64encodeLocal(sk.slice(32));
}
```
Implement `buildProvisioning`, `recoverUskFromCode`, `openUskFromDeviceWrap`, and the two tiny local b64 helpers (or import `b64`/`b64decode` from `@cadre/crypto`). `buildProvisioning`:
```ts
export async function buildProvisioning(device: { deviceId: string; devicePublicKey: string; deviceSecretKey: string }) {
  const usk = generateSymmetricKey(); // 32-byte secret used AS the recovery secret seed material? NO —
  // Use the recovery keypair's SECRET as USK: USK == recoverySecretKey (ed25519, b64). UPK == recoveryPublicKey.
  const { recoveryPublicKey, recoverySecretKey } = generateRecoveryKeyPair();
  const uskValue = recoverySecretKey;
  const recoveryCode = generateRecoveryCode();
  const recoveryCodeWrap = JSON.stringify(await sealWithRecoveryCode(uskValue, recoveryCode));
  const deviceWrap = sealUskForDevice(uskValue, recoverySecretKey, device.deviceId, device.devicePublicKey);
  return { recoveryPublicKey, recoverySecretKey, usk: uskValue, recoveryCode, recoveryCodeWrap, deviceWrap };
}

export async function recoverUskFromCode(input: { recoveryCodeWrap: string }, code: string): Promise<string | null> {
  const wrap = JSON.parse(input.recoveryCodeWrap) as RecoveryCodeWrap;
  return openWithRecoveryCode(wrap, code);
}

export function openUskFromDeviceWrap(wrap: { boxed: string; nonce: string; senderPublicKey: string }, deviceSecretKeyEdB64: string): string | null {
  const senderCurvePub = convertPublicKey(wrap.senderPublicKey);
  if (senderCurvePub === null) return null;
  const recipientCurveSecret = convertSecretKey(deviceSecretKeyEdB64);
  return boxOpen({ ciphertext: wrap.boxed, nonce: wrap.nonce }, senderCurvePub, recipientCurveSecret);
}
```
**Design note for the implementer:** `USK` *is* the recovery keypair's ed25519 secret key, and `UPK` its public key. Sealing `K_s` (T2) to `UPK` therefore uses `convertPublicKey(UPK)`; opening uses `convertSecretKey(USK)`. Keep `usk === recoverySecretKey` consistent across all tasks. Adjust the Task-9 test's `senderPublicKey` expectation to equal `recoveryPublicKey` accordingly.

- [ ] **Step 4: Run tests + typecheck** → PASS / clean.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/crypto/recovery.ts packages/client/src/crypto/recovery.test.ts
git commit -m "feat(desktop): client recovery key orchestration (provision/recover/sibling-wrap)"
```

---

## Task 10: Wire provisioning + sibling-fulfilment into login; recovery UI + scenario

**Files:**
- Modify: `packages/client/src/components/LoginPanel.tsx` (+ its test)
- Modify: `packages/client/src/scenarios/registry.tsx` (add a recovery scenario)

- [ ] **Step 1: On successful login/enrollment, ensure recovery is provisioned**

After auth yields `{ token, userId, deviceId }`, call `getRecoveryStatus`. If `!provisioned`: run `buildProvisioning(...)`, `provisionRecovery(...)`, persist `recoverySecretKey`/`usk` to the device's local secure store next to the device key, and **show the one-time `recoveryCode` in a dismissible panel** ("Save this recovery code — it's the only way to recover your sessions if you lose all devices"). If `provisioned` and this `deviceId ∈ devicesMissingWrap` is reported for *siblings*, and this device holds `usk`, fulfil each sibling via `sealUskForDevice` + `postRecoveryWrap`.

- [ ] **Step 2: Self-recovery entry point**

Add a "Recover with code" affordance on the login surface: fetch `getRecoveryCodeWrap` (after password login), prompt for the code, `recoverUskFromCode`; on success persist `usk` locally and continue. On `null`, show "incorrect recovery code".

- [ ] **Step 3: GUI verification (per CLAUDE.md / spec §15)**

Add a `recovery` scenario to `packages/client/src/scenarios/registry.tsx` (fake relay responder returning a not-provisioned status then accepting provision; and a code-recovery variant).
Run: `pnpm --filter @cadre/client screenshots` and **Read the PNGs** in `packages/client/screenshots/` to confirm the code panel + recover-with-code render.
Run: `pnpm --filter @cadre/client test:e2e` → green.

- [ ] **Step 4: Unit tests + typecheck**

Run: `pnpm --filter @cadre/client test` → PASS. `pnpm --filter @cadre/client typecheck` → clean.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src
git commit -m "feat(desktop): provision recovery key on login, sibling-wrap fulfilment, recover-with-code UI"
```

---

## Task 11: Phase gate — full typecheck + tests

- [ ] **Step 1: Workspace typecheck**

Run: `pnpm -r typecheck`
Expected: clean across all packages.

- [ ] **Step 2: Affected package tests**

Run: `pnpm --filter @cadre/crypto test && pnpm --filter @cadre/protocol test && pnpm --filter cadre-relay test && pnpm --filter @cadre/client test`
Expected: all PASS.

- [ ] **Step 3: GUI e2e**

Run: `pnpm --filter @cadre/client test:e2e`
Expected: green.

- [ ] **Step 4: Mark T1 complete**

Update the T1 task to completed; T2 (storage + control plane) is now unblocked.

---

## Self-Review (planner)

**Spec coverage (§12 T1 scope):**
- `User.recoveryPublicKey`/`recoveryCodeWrap` → Task 2 (schema), Tasks 3–5 (store).
- Provision `(UPK,USK)` at enrollment → Tasks 9–10.
- Sync `USK` to new devices → `UserRecoveryWrap` (Tasks 2–5), endpoints (Task 7), sibling-fulfilment (Task 10).
- Self-recovery via Argon2 code → Task 1 (KDF), Task 7 (`code-wrap`), Tasks 9–10 (recover flow).
- Argon2-KDF helper → Task 1. **Refinement of A11:** client-side KDF uses `hash-wasm` (browser-safe), not the server-only `@node-rs/argon2`; the latter remains for password hashing. Recorded here and to be reflected in spec §15.1 at T1 close.
- Protocol schemas → Task 6. Store both impls + dual-store tests → Tasks 3–5 (two-store rule honored).

**Placeholder scan:** Task 8 and Task 10 intentionally reference existing patterns (`shares.ts`, `LoginPanel.tsx`) rather than reproducing unread code; the implementer must open those files. Every backend task (1–7) carries complete code. The Task-9 `usk === recoverySecretKey` design note resolves the one ambiguity (USK is the recovery keypair secret; `senderPublicKey` in a device wrap equals `recoveryPublicKey`).

**Type consistency:** `UserRecoveryWrapRow`, `RecoveryWrapEntry`, `RecoveryCodeWrap` names are used identically across tasks. Endpoint shapes match the Task-6 schemas. `setUserRecoveryKey`/`getUserRecoveryKey`/`upsertUserRecoveryWrap`/`findUserRecoveryWrap`/`listUserRecoveryWraps` names are consistent in interface (Task 3), in-memory (Task 4), Prisma (Task 5), and routes (Task 7).

**Open item to fix at spec close:** update spec §15.1 to name `hash-wasm` for the client-side recovery-code KDF (A11 currently says `@node-rs/argon2` for the KDF — correct only for server password hashing).
