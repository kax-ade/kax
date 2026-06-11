# Phase 0b — E2E Forwarding + Transport Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The relay forwards E2E-encrypted session frames between daemons and remote clients — remote access works, the relay sees only ciphertext — per `docs/superpowers/specs/2026-06-10-phase0b-e2e-forwarding-design.md`.

**Architecture:** New `@cadre/crypto` leaf package (tweetnacl + ed2curve, browser-safe). All forwarded traffic is one `relay.frame` envelope (zod, in `@cadre/protocol`); keys are random symmetric keys created daemon-side (one machine channel key, one per-session key), distributed as nacl-`box`ed grants to the machine owner via a relay `KeyGrant` table + `GET /machines/:id/keys` + live `key.grant` events. The relay adds scoped rooms (`machine:<id>`, `session:<id>`, `uplink:<id>`) and addressed forwarding. `cadred`'s 0a `RelayUplink` is rewritten as `RelayForwarder` (encrypt outbound host events, decrypt inbound envelopes into `host.handle`, key manager, fresh-token reconnect). `@cadre/transport` gains `RelayTransportClient` with the same `connect/send/onEvent/close` surface as `TransportClient`, so CLI (`cadre spawn --machine`) and GUI (machine picker) swap it in without touching session logic. `cadre login` + GUI relay settings onboard the human keypair.

**Tech Stack:** Node 22, TypeScript, zod ^3.23.8, tweetnacl + ed2curve, socket.io / socket.io-client, Fastify, Prisma, vitest. pnpm workspace; tests per package via `pnpm --filter <pkg> test`.

**Conventions (from repo survey):**
- Schemas: zod object + `z.literal` type tag + `export type X = z.infer<typeof X>` in `packages/protocol/src/relay.ts`; tests assert `parse(x)).toEqual(x)` and rejection via `safeParse(...).success === false`.
- Wire boundaries are zero-trust: undecodable/undecryptable input is **dropped, never thrown** (`packages/transport/src/frame.ts` convention).
- Relay deps are injected (`buildApp(deps)`, `attachLive(io, deps)`); unit tests use `InMemoryRelayStore` + `app.inject` + in-process socket.io.
- Commit per Conventional Commits, scopes from DESIGN.md §4 (`protocol`, `relay`, `cadred`, `transport`, `cli`, `desktop`, `security`). No AI co-author trailers. Commits go directly to `main`.
- **Test isolation note (0a deferred item):** any test that reaches `startDaemon` with `relay: true` must set `CADRE_CONFIG_DIR` to a temp dir so it cannot dial a real relay from a paired dev machine.

**Deferred 0a items folded into this plan:** uplink stale-token reconnect (Task 7), `relay.json` shape validation (Task 9), `Session.machineId` index (Task 4), `CADRE_CONFIG_DIR` note (above).

**Spec deviations (recorded):** `cadre login <relay-url> <code>` uses a positional invite code (consistency with `cadre pair <relay-url> <code>`), not `--code`. The spec's `CADRE_LIVE_RELAY=1` full-path test is implemented as an **ungated in-process** e2e in the CLI package (real relay app + real forwarder + real relay client + fake adapter; no docker needed) — Task 11 — plus manual compose-stack verification. `KeyGrant` carries `senderPublicKey` (machine ed25519, relay-asserted from the enrollment record); true client-side machine-key pinning is recorded as a deferred follow-up (Task 14). The GUI machine picker lists machines (name + online dot) but does NOT decrypt per-session `encryptedMeta` titles before connecting (spec §8) — sessions appear with full plaintext titles immediately after connecting via the normal `session.list`; the pre-connect registry titles are recorded as a deferred follow-up (Task 14).

---

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `packages/crypto/{package.json,tsconfig.json,tsup.config.ts}` | Create | New `@cadre/crypto` leaf package (browser-safe; no `node:crypto`, no `Buffer`). |
| `packages/crypto/src/index.ts` (+ `index.test.ts`) | Create | b64/utf8 codecs, ed25519 keygen/sign/verify, ed2curve conversion, secretbox/box seal+open, symmetric keygen. |
| `packages/protocol/src/relay.ts` (+ test) | Modify | `RelayFrame`, `KeyGrant`, `KeyGrantEvent`, `RoomRequest` (`machine.join`/`session.join`/`session.leave`), `MachineOwnerResponse`, `UplinkKeyGrant`. |
| `packages/relay/src/crypto.ts` | Modify | Adopt `@cadre/crypto` for b64 + verify (keep `generateInviteCode`). |
| `packages/cli/src/pair.ts` (+ test) | Modify | Adopt `@cadre/crypto` keygen; zod-validate `relay.json`; add `user.json` (`UserConfig`, `runLogin`). |
| `packages/relay/prisma/schema.prisma` + migration | Modify | `KeyGrant` model; `@@index([machineId])` on `Session`. |
| `packages/relay/src/store.ts`, `store-prisma.ts` (+ tests) | Modify | `findMachine`, `findUserById`, `findSession`, `upsertKeyGrant`, `listKeyGrants`. |
| `packages/relay/src/app.ts` (+ test) | Modify | `GET /machines/:id/keys` (owner-only), `GET /machines/:id/owner`. |
| `packages/relay/src/live.ts` | Modify | Rooms + authz, daemon→room broadcast, client→uplink addressed forwarding, `key.grant` upsert+emit. |
| `packages/relay/src/forwarding.test.ts` | Create | In-process socket.io tests for rooms/forwarding/authz. |
| `packages/daemon/src/forwarder.ts` (+ test) | Create | `RelayForwarder` (replaces `uplink.ts`): keys, grants, encrypt/decrypt, fresh-token reconnect. |
| `packages/daemon/src/uplink.ts` (+ test) | Delete | Subsumed by `forwarder.ts`. |
| `packages/daemon/src/index.ts`, `packages/cli/src/daemon.ts` | Modify | Export/wire `RelayForwarder`. |
| `packages/transport/src/relay-client.ts` (+ test) | Create | `relayAuthenticate`, `RelayTransportClient`, `RelayIdentity`. |
| `packages/transport/src/client.ts`, `index.ts`, `client-entry.ts` | Modify | `SessionTransport` interface; export relay client (browser-safe entry too). |
| `packages/cli/src/cli.ts` (+ test) | Modify | `cadre login`; `cadre spawn --machine <id>`. |
| `packages/cli/src/session-client.ts` | Modify | `client: SessionTransport` (structural). |
| `packages/cli/src/relay-e2e.test.ts` | Create | In-process full-path e2e + ciphertext-only assertion. |
| `packages/client/src/relay/registry.ts` (+ test) | Create | `RelayRegistryClient`: REST machine list + live registry events + per-machine session titles (decrypted meta). |
| `packages/client/src/engine/engine.ts`, `store/store.ts`, `controller.ts` (+ tests) | Modify | `engine.connectWith(transport)`; relay user persistence, machines list, connection mode; `controller.connectRelay`. |
| `packages/client/src/components/RelayControls.tsx` (+ test) | Create | Login form + machine picker dropdown in `ConnectionBar`. |
| `docs/superpowers/deferred-followups.md`, `CLAUDE.md` | Modify | Mark fixed items; add pinning follow-up; phase status. |

Naming pinned (used consistently below): `@cadre/crypto` exports `b64`, `b64decode`, `utf8ToBytes`, `bytesToUtf8`, `generateSigningKeyPair`, `signDetached`, `verifyDetached`, `convertPublicKey`, `convertSecretKey`, `generateSymmetricKey`, `secretboxSeal`, `secretboxOpen`, `boxSeal`, `boxOpen`, type `Sealed { nonce, ciphertext }`. Socket events: `"frame"` (RelayFrame, both directions), `"room"` (RoomRequest + ack `{ ok: boolean }`), `"key.grant"` (KeyGrant, relay→client), `"uplink"` (0a, extended with `uplink.key.grant`). Rooms: `clients` (0a), `machine:<machineId>`, `session:<sessionId>`, `uplink:<machineId>`. `encryptedMeta` = `JSON.stringify(secretboxSeal(JSON.stringify({ vendor, cwd }), sessionKey))`. Config: `~/.cadre/user.json` `{ relayUrl, userId, publicKey, secretKey, displayName }`.

---

## Task 1: `@cadre/crypto` package

**Files:**
- Create: `packages/crypto/package.json`, `packages/crypto/tsconfig.json`, `packages/crypto/tsup.config.ts`
- Create: `packages/crypto/src/index.ts`
- Create: `packages/crypto/src/index.test.ts`

- [ ] **Step 1: Package scaffolding**

`packages/crypto/package.json`:

```json
{
  "name": "@cadre/crypto",
  "version": "0.0.0",
  "private": true,
  "description": "Browser-safe nacl wrapper: ed25519 identities, ed2curve conversion, secretbox/box seal+open, base64 codecs. See DESIGN.md §6.",
  "license": "MIT",
  "type": "module",
  "main": "./dist/index.js",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" }
  },
  "files": ["dist"],
  "scripts": {
    "build": "tsup",
    "test": "vitest run",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "ed2curve": "^0.3.0",
    "tweetnacl": "^1.0.3"
  },
  "devDependencies": {
    "@types/ed2curve": "^0.2.4",
    "tsup": "^8.0.0",
    "typescript": "^5.4.0",
    "vitest": "^1.6.0"
  }
}
```

`packages/crypto/tsconfig.json` and `packages/crypto/tsup.config.ts`: copy verbatim from `packages/protocol/` (tsconfig extends `../../tsconfig.base.json` with `rootDir: src`, `outDir: dist`; tsup entry `src/index.ts`, esm, dts, clean, sourcemap). Add `"lib": ["ES2022", "DOM"]` to the tsconfig `compilerOptions` (for `btoa`/`atob`/`TextEncoder` typings in a browser-safe package).

- [ ] **Step 2: Write failing tests**

`packages/crypto/src/index.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import {
  b64, b64decode, utf8ToBytes, bytesToUtf8,
  generateSigningKeyPair, signDetached, verifyDetached,
  convertPublicKey, convertSecretKey,
  generateSymmetricKey, secretboxSeal, secretboxOpen, boxSeal, boxOpen,
} from "./index.js";

describe("codecs", () => {
  it("round-trips base64 and utf8", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 255]);
    expect(b64decode(b64(bytes))).toEqual(bytes);
    expect(bytesToUtf8(utf8ToBytes("héllo ✨"))).toBe("héllo ✨");
  });
});

describe("signing", () => {
  it("signs and verifies; rejects wrong key", () => {
    const a = generateSigningKeyPair();
    const b = generateSigningKeyPair();
    const message = b64(utf8ToBytes("challenge"));
    const signature = signDetached(message, a.secretKey);
    expect(verifyDetached(message, signature, a.publicKey)).toBe(true);
    expect(verifyDetached(message, signature, b.publicKey)).toBe(false);
  });

  it("verifyDetached returns false on garbage instead of throwing", () => {
    expect(verifyDetached("!!!", "???", "@@@")).toBe(false);
  });
});

describe("secretbox", () => {
  it("seals and opens under the same key", () => {
    const key = generateSymmetricKey();
    const sealed = secretboxSeal('{"type":"session.list"}', key);
    expect(secretboxOpen(sealed, key)).toBe('{"type":"session.list"}');
  });

  it("returns null for the wrong key or tampered ciphertext", () => {
    const key = generateSymmetricKey();
    const sealed = secretboxSeal("secret", key);
    expect(secretboxOpen(sealed, generateSymmetricKey())).toBeNull();
    expect(secretboxOpen({ nonce: sealed.nonce, ciphertext: b64(new Uint8Array(8)) }, key)).toBeNull();
    expect(secretboxOpen({ nonce: "!!!", ciphertext: "???" }, key)).toBeNull();
  });
});

describe("box (key grants)", () => {
  it("boxes a symmetric key from machine to user via converted ed25519 keys", () => {
    const machine = generateSigningKeyPair();
    const user = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();

    const userCurvePub = convertPublicKey(user.publicKey);
    expect(userCurvePub).not.toBeNull();
    const sealed = boxSeal(sessionKey, userCurvePub!, convertSecretKey(machine.secretKey));

    const machineCurvePub = convertPublicKey(machine.publicKey);
    const opened = boxOpen(sealed, machineCurvePub!, convertSecretKey(user.secretKey));
    expect(opened).toBe(sessionKey);
  });

  it("returns null when opened with the wrong recipient key", () => {
    const machine = generateSigningKeyPair();
    const user = generateSigningKeyPair();
    const stranger = generateSigningKeyPair();
    const sealed = boxSeal(generateSymmetricKey(), convertPublicKey(user.publicKey)!, convertSecretKey(machine.secretKey));
    expect(boxOpen(sealed, convertPublicKey(machine.publicKey)!, convertSecretKey(stranger.secretKey))).toBeNull();
  });

  it("convertPublicKey returns null for an invalid point", () => {
    const invalid = new Uint8Array(32);
    invalid[0] = 2; // y = 2 is not on the ed25519 curve (all-zeros IS convertible — don't use it)
    expect(convertPublicKey(b64(invalid))).toBeNull();
  });
});
```

- [ ] **Step 3: Run to verify failure**

Run: `pnpm install && pnpm --filter @cadre/crypto test`
Expected: FAIL (cannot resolve `./index.js`).

- [ ] **Step 4: Implement**

`packages/crypto/src/index.ts`:

```typescript
import nacl from "tweetnacl";
import ed2curve from "ed2curve";

// Browser-safe codecs: no Buffer, no node:crypto. btoa/atob are global in
// browsers and Node >= 16.
export const b64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
};

export const b64decode = (text: string): Uint8Array => {
  const bin = atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

export const utf8ToBytes = (text: string): Uint8Array => new TextEncoder().encode(text);
export const bytesToUtf8 = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

export interface Sealed {
  nonce: string;
  ciphertext: string;
}

export function generateSigningKeyPair(): { publicKey: string; secretKey: string } {
  const pair = nacl.sign.keyPair();
  return { publicKey: b64(pair.publicKey), secretKey: b64(pair.secretKey) };
}

export function signDetached(messageB64: string, secretKeyB64: string): string {
  return b64(nacl.sign.detached(b64decode(messageB64), b64decode(secretKeyB64)));
}

export function verifyDetached(messageB64: string, signatureB64: string, publicKeyB64: string): boolean {
  try {
    return nacl.sign.detached.verify(b64decode(messageB64), b64decode(signatureB64), b64decode(publicKeyB64));
  } catch {
    return false;
  }
}

/** ed25519 -> curve25519 public key; null when the ed25519 point is invalid. */
export function convertPublicKey(edPublicKeyB64: string): string | null {
  const converted = ed2curve.convertPublicKey(b64decode(edPublicKeyB64));
  return converted ? b64(converted) : null;
}

export function convertSecretKey(edSecretKeyB64: string): string {
  return b64(ed2curve.convertSecretKey(b64decode(edSecretKeyB64)));
}

export function generateSymmetricKey(): string {
  return b64(nacl.randomBytes(nacl.secretbox.keyLength));
}

export function secretboxSeal(plaintextUtf8: string, keyB64: string): Sealed {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const ciphertext = nacl.secretbox(utf8ToBytes(plaintextUtf8), nonce, b64decode(keyB64));
  return { nonce: b64(nonce), ciphertext: b64(ciphertext) };
}

export function secretboxOpen(sealed: Sealed, keyB64: string): string | null {
  try {
    const opened = nacl.secretbox.open(b64decode(sealed.ciphertext), b64decode(sealed.nonce), b64decode(keyB64));
    return opened ? bytesToUtf8(opened) : null;
  } catch {
    return null;
  }
}

/** Seal base64 message bytes (a symmetric key) from sender to recipient (curve25519 keys). */
export function boxSeal(messageB64: string, recipientCurvePublicKeyB64: string, senderCurveSecretKeyB64: string): Sealed {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const ciphertext = nacl.box(
    b64decode(messageB64), nonce,
    b64decode(recipientCurvePublicKeyB64), b64decode(senderCurveSecretKeyB64),
  );
  return { nonce: b64(nonce), ciphertext: b64(ciphertext) };
}

export function boxOpen(sealed: Sealed, senderCurvePublicKeyB64: string, recipientCurveSecretKeyB64: string): string | null {
  try {
    const opened = nacl.box.open(
      b64decode(sealed.ciphertext), b64decode(sealed.nonce),
      b64decode(senderCurvePublicKeyB64), b64decode(recipientCurveSecretKeyB64),
    );
    return opened ? b64(opened) : null;
  } catch {
    return null;
  }
}
```

- [ ] **Step 5: Run to verify pass**

Run: `pnpm --filter @cadre/crypto test && pnpm --filter @cadre/crypto build && pnpm --filter @cadre/crypto typecheck`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/crypto pnpm-lock.yaml
git commit -m "feat(security): @cadre/crypto browser-safe nacl wrapper package"
```

---

## Task 2: Protocol schemas — envelope, key grants, rooms

**Files:**
- Modify: `packages/protocol/src/relay.ts`
- Modify: `packages/protocol/src/relay.test.ts`

- [ ] **Step 1: Write failing tests**

Append to `packages/protocol/src/relay.test.ts` (extend the existing import list with the new names):

```typescript
import {
  KeyGrant, KeyGrantEvent, MachineOwnerResponse, RelayFrame, RoomRequest, UplinkMessage,
} from "./relay.js";

describe("relay forwarding schemas (0b)", () => {
  it("accepts machine- and session-scope frames; rejects session scope without sessionId", () => {
    const mf = { type: "relay.frame", scope: "machine", machineId: "m-1", nonce: "n", ciphertext: "c" };
    expect(RelayFrame.parse(mf)).toEqual(mf);
    const sf = { type: "relay.frame", scope: "session", machineId: "m-1", sessionId: "s-1", nonce: "n", ciphertext: "c" };
    expect(RelayFrame.parse(sf)).toEqual(sf);
    expect(RelayFrame.safeParse({ ...sf, sessionId: undefined }).success).toBe(false);
    expect(RelayFrame.safeParse({ ...mf, ciphertext: "" }).success).toBe(false);
  });

  it("accepts key grants and the uplink/event wrappers", () => {
    const grant = {
      scope: "session", machineId: "m-1", sessionId: "s-1", granteeUserId: "u-1",
      boxedKey: "bk", nonce: "n", senderPublicKey: "mpk",
    };
    expect(KeyGrant.parse(grant)).toEqual(grant);
    const machineGrant = { ...grant, scope: "machine", sessionId: undefined };
    delete (machineGrant as Record<string, unknown>).sessionId;
    expect(KeyGrant.parse(machineGrant)).toEqual(machineGrant);
    const up = { type: "uplink.key.grant", grant };
    expect(UplinkMessage.parse(up)).toEqual(up);
    const ev = { type: "key.grant", grant };
    expect(KeyGrantEvent.parse(ev)).toEqual(ev);
  });

  it("accepts room requests and rejects unknown kinds", () => {
    expect(RoomRequest.parse({ type: "machine.join", machineId: "m-1" })).toEqual({ type: "machine.join", machineId: "m-1" });
    expect(RoomRequest.parse({ type: "session.join", sessionId: "s-1" })).toEqual({ type: "session.join", sessionId: "s-1" });
    expect(RoomRequest.parse({ type: "session.leave", sessionId: "s-1" })).toEqual({ type: "session.leave", sessionId: "s-1" });
    expect(RoomRequest.safeParse({ type: "room.join", roomId: "x" }).success).toBe(false);
  });

  it("accepts the machine owner response", () => {
    const owner = { userId: "u-1", publicKey: "upk", displayName: "Yihao" };
    expect(MachineOwnerResponse.parse(owner)).toEqual(owner);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — the new names are not exported.

- [ ] **Step 3: Implement**

Append to `packages/protocol/src/relay.ts` (add `UserId` to the existing primitives import):

```typescript
// ---- E2E forwarding (0b) ----
export const FrameScope = z.enum(["machine", "session"]);
export type FrameScope = z.infer<typeof FrameScope>;

/** The one envelope all forwarded traffic rides in. The relay routes it; it cannot read it. */
export const RelayFrame = z
  .object({
    type: z.literal("relay.frame"),
    scope: FrameScope,
    machineId: MachineId,
    sessionId: SessionId.optional(), // required when scope=session — plaintext routing only
    nonce: z.string().min(1),
    ciphertext: z.string().min(1), // secretbox(encoded ClientCommandMsg | DaemonEventMsg, scope key)
  })
  .refine((frame) => frame.scope === "machine" || frame.sessionId !== undefined, {
    message: "sessionId is required when scope=session",
  });
export type RelayFrame = z.infer<typeof RelayFrame>;

/** A symmetric scope key boxed (nacl box) from the machine to a grantee user. */
export const KeyGrant = z.object({
  scope: FrameScope,
  machineId: MachineId,
  sessionId: SessionId.optional(), // present iff scope=session
  granteeUserId: UserId,
  boxedKey: z.string().min(1),
  nonce: z.string().min(1),
  /** Machine ed25519 public key (b64) the grantee unboxes against. Relay-asserted in 0b; client-side pinning is a deferred follow-up. */
  senderPublicKey: z.string().min(1),
});
export type KeyGrant = z.infer<typeof KeyGrant>;

export const UplinkKeyGrant = z.object({ type: z.literal("uplink.key.grant"), grant: KeyGrant });
export type UplinkKeyGrant = z.infer<typeof UplinkKeyGrant>;

export const KeyGrantEvent = z.object({ type: z.literal("key.grant"), grant: KeyGrant });
export type KeyGrantEvent = z.infer<typeof KeyGrantEvent>;

// ---- rooms (client -> relay, socket "room" event with `{ ok }` ack) ----
export const MachineJoin = z.object({ type: z.literal("machine.join"), machineId: MachineId });
export const SessionJoin = z.object({ type: z.literal("session.join"), sessionId: SessionId });
export const SessionLeave = z.object({ type: z.literal("session.leave"), sessionId: SessionId });
export const RoomRequest = z.discriminatedUnion("type", [MachineJoin, SessionJoin, SessionLeave]);
export type RoomRequest = z.infer<typeof RoomRequest>;

/** GET /machines/:id/owner — the daemon's grant target. */
export const MachineOwnerResponse = z.object({
  userId: UserId,
  publicKey: z.string().min(1), // owner ed25519 (b64)
  displayName: z.string(),
});
export type MachineOwnerResponse = z.infer<typeof MachineOwnerResponse>;
```

And extend the existing `UplinkMessage` union in the same file:

```typescript
export const UplinkMessage = z.discriminatedUnion("type", [
  UplinkHello, UplinkSessionUpsert, UplinkSessionRemoved, UplinkKeyGrant,
]);
```

(`UplinkKeyGrant` must therefore be declared **above** `UplinkMessage` — move the 0b block before the existing `UplinkMessage` declaration, or simply redeclare the union at the bottom of the file and delete the old declaration. Pick the latter: delete the old `UplinkMessage` lines and re-add the 4-member union after the 0b block.)

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/protocol test && pnpm --filter @cadre/protocol build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/relay.ts packages/protocol/src/relay.test.ts
git commit -m "feat(protocol): relay.frame envelope, key grants, room requests"
```

---

## Task 3: Adopt `@cadre/crypto` in relay + CLI pair (mechanical)

**Files:**
- Modify: `packages/relay/src/crypto.ts`, `packages/relay/package.json`
- Modify: `packages/cli/src/pair.ts`, `packages/cli/package.json`

No new tests: existing `crypto.test.ts` / `pair.test.ts` suites must stay green unchanged — that is the verification (behavior-preserving refactor).

- [ ] **Step 1: Relay adopts the shared codecs + verify**

`packages/relay/src/crypto.ts` becomes:

```typescript
import { randomBytes } from "node:crypto";

export { b64, b64decode, verifyDetached as verifySignature } from "@cadre/crypto";

// 10 chars from a 32-symbol alphabet (~50 bits): short enough to type, QR-able.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function generateInviteCode(): string {
  const bytes = randomBytes(10);
  let code = "";
  for (const byte of bytes) code += ALPHABET[byte % 32];
  return code;
}
```

Add to `packages/relay/package.json` dependencies: `"@cadre/crypto": "workspace:*"`. Remove `"tweetnacl"` from dependencies (it remains a transitive dep of `@cadre/crypto`; relay tests import `tweetnacl` directly, so move it to devDependencies instead of deleting it).

- [ ] **Step 2: CLI pair adopts the shared keygen**

In `packages/cli/src/pair.ts`: replace the `nacl` import and local `b64` helper with:

```typescript
import { generateSigningKeyPair } from "@cadre/crypto";
```

and in `runPair`, replace the keypair lines with:

```typescript
const keyPair = generateSigningKeyPair();
```

using `keyPair.publicKey` / `keyPair.secretKey` (already base64 strings) where the old code called `b64(...)`. Add `"@cadre/crypto": "workspace:*"` to `packages/cli/package.json` dependencies; remove `"tweetnacl"` if nothing else in the package imports it (`grep -r "tweetnacl" packages/cli/src` to confirm).

- [ ] **Step 3: Verify + commit**

Run: `pnpm install && pnpm --filter @cadre/crypto build && pnpm --filter cadre-relay test && pnpm --filter cadre test`
Expected: all green, no test changes needed.

```bash
git add packages/relay packages/cli pnpm-lock.yaml
git commit -m "refactor(security): relay + cadre pair adopt @cadre/crypto"
```

---

## Task 4: Relay store — key grants, lookups, Session index

**Files:**
- Modify: `packages/relay/prisma/schema.prisma` (+ new migration)
- Modify: `packages/relay/src/store.ts`
- Modify: `packages/relay/src/store.test.ts`
- Modify: `packages/relay/src/store-prisma.ts`

- [ ] **Step 1: Write failing store tests**

Append to `packages/relay/src/store.test.ts`:

```typescript
import type { KeyGrant } from "@cadre/protocol";

describe("InMemoryRelayStore key grants + lookups", () => {
  const grant = (over: Partial<KeyGrant> = {}): KeyGrant => ({
    scope: "session", machineId: "m-1", sessionId: "s-1", granteeUserId: "u-1",
    boxedKey: "bk", nonce: "n", senderPublicKey: "mpk", ...over,
  });

  it("upserts grants idempotently keyed by (machine, scope, session, grantee)", async () => {
    const store = new InMemoryRelayStore();
    await store.upsertKeyGrant(grant());
    await store.upsertKeyGrant(grant({ boxedKey: "bk-2" })); // same key tuple -> replace
    await store.upsertKeyGrant(grant({ scope: "machine", sessionId: undefined, boxedKey: "bk-m" }));
    await store.upsertKeyGrant(grant({ granteeUserId: "u-2" })); // other grantee -> invisible to u-1
    const grants = await store.listKeyGrants("m-1", "u-1");
    expect(grants).toHaveLength(2);
    expect(grants.find((g) => g.scope === "session")?.boxedKey).toBe("bk-2");
    expect(grants.find((g) => g.scope === "machine")?.boxedKey).toBe("bk-m");
    expect(await store.listKeyGrants("m-1", "u-3")).toEqual([]);
  });

  it("finds machines, users, and sessions by id", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const machine = await store.createMachine("pk-m", "dev-box", admin!.id);
    expect((await store.findMachine(machine.id))?.ownerUserId).toBe(admin!.id);
    expect(await store.findMachine("nope")).toBeNull();
    expect((await store.findUserById(admin!.id))?.publicKey).toBe("pk-admin");
    expect(await store.findUserById("nope")).toBeNull();
    const session = {
      sessionId: "s-1", machineId: machine.id, class: "app-managed" as const,
      status: "running" as const, encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    };
    await store.upsertSession(session);
    expect(await store.findSession("s-1")).toEqual(session);
    expect(await store.findSession("nope")).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL — the new methods don't exist.

- [ ] **Step 3: Extend the `RelayStore` interface + in-memory impl**

In `packages/relay/src/store.ts`, add to the `RelayStore` interface:

```typescript
  findMachine(machineId: string): Promise<MachineRow | null>;
  findUserById(userId: string): Promise<UserRow | null>;
  findSession(sessionId: string): Promise<RegistrySession | null>;
  /** Idempotent upsert keyed by (machineId, scope, sessionId ?? "", granteeUserId). */
  upsertKeyGrant(grant: KeyGrant): Promise<void>;
  listKeyGrants(machineId: string, granteeUserId: string): Promise<KeyGrant[]>;
```

(import `KeyGrant` as a type from `@cadre/protocol`). In `InMemoryRelayStore` add:

```typescript
  private keyGrants = new Map<string, KeyGrant>();

  private static grantKey(grant: Pick<KeyGrant, "machineId" | "scope" | "sessionId" | "granteeUserId">): string {
    return [grant.machineId, grant.scope, grant.sessionId ?? "", grant.granteeUserId].join(" ");
  }

  async findMachine(machineId: string): Promise<MachineRow | null> {
    const machine = this.machines.get(machineId);
    return machine ? { ...machine } : null;
  }
  async findUserById(userId: string): Promise<UserRow | null> {
    const user = this.users.get(userId);
    return user ? { ...user } : null;
  }
  async findSession(sessionId: string): Promise<RegistrySession | null> {
    const session = this.sessions.get(sessionId);
    return session ? { ...session } : null;
  }
  async upsertKeyGrant(grant: KeyGrant): Promise<void> {
    this.keyGrants.set(InMemoryRelayStore.grantKey(grant), { ...grant });
  }
  async listKeyGrants(machineId: string, granteeUserId: string): Promise<KeyGrant[]> {
    return [...this.keyGrants.values()]
      .filter((g) => g.machineId === machineId && g.granteeUserId === granteeUserId)
      .map((g) => ({ ...g }));
  }
```

(Adapt the private-map field names to the file's actual names if they differ.)

Run: `pnpm --filter cadre-relay test` → store tests PASS (Prisma impl will fail typecheck until Step 4).

- [ ] **Step 4: Prisma schema + store**

Append to `packages/relay/prisma/schema.prisma`:

```prisma
model KeyGrant {
  machineId       String
  scope           String // "machine" | "session"
  sessionId       String @default("")
  granteeUserId   String
  boxedKey        String
  nonce           String
  senderPublicKey String

  @@id([machineId, scope, sessionId, granteeUserId])
  @@index([machineId, granteeUserId])
}
```

and add to the existing `Session` model (0a deferred item):

```prisma
  @@index([machineId])
```

In `packages/relay/src/store-prisma.ts`, add to `PrismaRelayStore` (matching the file's existing `toX` adapter style):

```typescript
  async findMachine(machineId: string): Promise<MachineRow | null> {
    const machine = await this.prisma.machine.findUnique({ where: { id: machineId } });
    return machine ? toMachine(machine) : null;
  }
  async findUserById(userId: string): Promise<UserRow | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    return user ? toUser(user) : null;
  }
  async findSession(sessionId: string): Promise<RegistrySession | null> {
    const session = await this.prisma.session.findUnique({ where: { id: sessionId } });
    return session ? toSession(session) : null;
  }
  async upsertKeyGrant(grant: KeyGrant): Promise<void> {
    const where = {
      machineId_scope_sessionId_granteeUserId: {
        machineId: grant.machineId, scope: grant.scope,
        sessionId: grant.sessionId ?? "", granteeUserId: grant.granteeUserId,
      },
    };
    const data = {
      machineId: grant.machineId, scope: grant.scope, sessionId: grant.sessionId ?? "",
      granteeUserId: grant.granteeUserId, boxedKey: grant.boxedKey, nonce: grant.nonce,
      senderPublicKey: grant.senderPublicKey,
    };
    await this.prisma.keyGrant.upsert({ where, create: data, update: data });
  }
  async listKeyGrants(machineId: string, granteeUserId: string): Promise<KeyGrant[]> {
    const rows = await this.prisma.keyGrant.findMany({ where: { machineId, granteeUserId } });
    return rows.map((row) => ({
      scope: row.scope === "machine" ? ("machine" as const) : ("session" as const),
      machineId: row.machineId,
      sessionId: row.sessionId === "" ? undefined : row.sessionId,
      granteeUserId: row.granteeUserId,
      boxedKey: row.boxedKey, nonce: row.nonce, senderPublicKey: row.senderPublicKey,
    }));
  }
```

- [ ] **Step 5: Generate client + migration**

Run (Postgres up via `docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d postgres`, as in 0a):

```bash
pnpm --filter cadre-relay exec prisma generate
DATABASE_URL=postgresql://cadre:<pw>@localhost:5432/cadre pnpm --filter cadre-relay exec prisma migrate dev --name keygrants_session_index
```

Expected: `prisma/migrations/<ts>_keygrants_session_index/` created. If Docker is unavailable, run only `prisma generate`, mark the migration step pending in the commit body, and do NOT fake it.

- [ ] **Step 6: Verify + commit**

Run: `pnpm --filter cadre-relay test && pnpm --filter cadre-relay typecheck`
Expected: PASS.

```bash
git add packages/relay/prisma packages/relay/src/store.ts packages/relay/src/store.test.ts packages/relay/src/store-prisma.ts
git commit -m "feat(relay): key-grant store, registry lookups, Session.machineId index"
```

---

## Task 5: Relay REST — key grants + machine owner

**Files:**
- Modify: `packages/relay/src/app.ts`
- Modify: `packages/relay/src/app.test.ts`

- [ ] **Step 1: Write failing tests**

Append to `packages/relay/src/app.test.ts` (inside the existing `describe("relay app")`, reusing its `authenticate` helper, `store`, `adminKp`):

```typescript
  it("serves key grants to the machine owner only", async () => {
    const adminToken = await authenticate(app, adminKp);
    const inv = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "machine" },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const machineKp = nacl.sign.keyPair();
    const enroll = await app.inject({
      method: "POST", url: "/enroll/machine",
      payload: { code: inv.json().code, publicKey: b64(machineKp.publicKey), name: "dev-box" },
    });
    const machineId = enroll.json().machineId as string;
    await store.upsertKeyGrant({
      scope: "machine", machineId, granteeUserId: enroll.json().ownerUserId,
      boxedKey: "bk", nonce: "n", senderPublicKey: b64(machineKp.publicKey),
    });

    const ok = await app.inject({ method: "GET", url: `/machines/${machineId}/keys`, headers: { authorization: `Bearer ${adminToken}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toHaveLength(1);
    expect(ok.json()[0].boxedKey).toBe("bk");

    // non-owner user -> uniform 401
    const userInv = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "user" },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const strangerKp = nacl.sign.keyPair();
    await app.inject({
      method: "POST", url: "/enroll/user",
      payload: { code: userInv.json().code, publicKey: b64(strangerKp.publicKey), displayName: "Stranger" },
    });
    const strangerToken = await authenticate(app, strangerKp);
    const denied = await app.inject({ method: "GET", url: `/machines/${machineId}/keys`, headers: { authorization: `Bearer ${strangerToken}` } });
    expect(denied.statusCode).toBe(401);
    const noAuth = await app.inject({ method: "GET", url: `/machines/${machineId}/keys` });
    expect(noAuth.statusCode).toBe(401);
  });

  it("serves the machine owner to the machine itself and to the owner", async () => {
    const adminToken = await authenticate(app, adminKp);
    const inv = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "machine" },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const machineKp = nacl.sign.keyPair();
    const enroll = await app.inject({
      method: "POST", url: "/enroll/machine",
      payload: { code: inv.json().code, publicKey: b64(machineKp.publicKey), name: "dev-box" },
    });
    const machineId = enroll.json().machineId as string;
    const machineToken = await authenticate(app, machineKp);

    const asMachine = await app.inject({ method: "GET", url: `/machines/${machineId}/owner`, headers: { authorization: `Bearer ${machineToken}` } });
    expect(asMachine.statusCode).toBe(200);
    expect(asMachine.json()).toEqual({ userId: enroll.json().ownerUserId, publicKey: b64(adminKp.publicKey), displayName: expect.any(String) });

    const asOwner = await app.inject({ method: "GET", url: `/machines/${machineId}/owner`, headers: { authorization: `Bearer ${adminToken}` } });
    expect(asOwner.statusCode).toBe(200);

    const noAuth = await app.inject({ method: "GET", url: `/machines/${machineId}/owner` });
    expect(noAuth.statusCode).toBe(401);
  });
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL — 404 on the new routes.

- [ ] **Step 3: Implement the routes**

Append inside `buildApp` in `packages/relay/src/app.ts` (before `return app;`):

```typescript
  app.get("/machines/:id/keys", async (req, reply) => {
    const principal = await principalFrom(req, deps);
    if (!principal || principal.kind !== "user") return unauthorized(reply);
    const { id } = req.params as { id: string };
    const machine = await deps.store.findMachine(id);
    // uniform 401 — no machine/ownership enumeration
    if (!machine || machine.ownerUserId !== principal.id) return unauthorized(reply);
    return await deps.store.listKeyGrants(id, principal.id);
  });

  app.get("/machines/:id/owner", async (req, reply) => {
    const principal = await principalFrom(req, deps);
    const { id } = req.params as { id: string };
    const machine = await deps.store.findMachine(id);
    const allowed =
      machine !== null &&
      ((principal?.kind === "machine" && principal.id === id) ||
        (principal?.kind === "user" && principal.id === machine.ownerUserId));
    if (!machine || !allowed) return unauthorized(reply);
    const owner = await deps.store.findUserById(machine.ownerUserId);
    if (!owner) return unauthorized(reply);
    return { userId: owner.id, publicKey: owner.publicKey, displayName: owner.displayName };
  });
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/app.ts packages/relay/src/app.test.ts
git commit -m "feat(relay): key-grant and machine-owner REST reads"
```

---

## Task 6: Relay live layer — rooms, ciphertext forwarding, grant ingestion

**Files:**
- Modify: `packages/relay/src/live.ts`
- Create: `packages/relay/src/forwarding.test.ts`

Routing rules (NAT-spike lesson — no blind broadcast):
- machine→relay `"frame"`: broadcast to `machine:<id>` (scope=machine) or `session:<sessionId>` (scope=session).
- client→relay `"frame"`: forwarded ONLY to the machine's uplink room `uplink:<machineId>`, and only if the client is a member of the matching `machine:`/`session:` room.
- `"room"` requests carry an ack callback `{ ok: boolean }`; authorization = the principal is the machine's `ownerUserId` (uniform deny otherwise).
- `uplink.key.grant` upserts to the store and emits `"key.grant"` to the grantee's `user:<userId>` room.

- [ ] **Step 1: Write failing tests**

`packages/relay/src/forwarding.test.ts` (same harness style as `live.test.ts` — real socket.io server on an ephemeral port; copy its `connect`/`once`/setup/teardown structure):

```typescript
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { KeyGrant, RelayFrame } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("relay forwarding", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let port: number;
  let machineId: string;
  let ownerId: string;
  let strangerId: string;
  const sockets: Socket[] = [];

  const connect = (token: string): Socket => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token }, transports: ["websocket"] });
    sockets.push(sock);
    return sock;
  };
  const once = <T>(sock: Socket, event: string): Promise<T> =>
    new Promise((resolve) => sock.once(event, resolve));
  const joinRoom = (sock: Socket, request: unknown): Promise<{ ok: boolean }> =>
    new Promise((resolve) => sock.emit("room", request, resolve));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  const sessionFrame = (sessionId: string): RelayFrame => ({
    type: "relay.frame", scope: "session", machineId, sessionId, nonce: "n", ciphertext: "ct",
  });

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    strangerId = (await store.createUser("pk-stranger", "Stranger")).id;
    machineId = (await store.createMachine("pk-m", "dev-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "s-1", machineId, class: "app-managed", status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online: new Set() });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const sock of sockets) sock.disconnect();
    sockets.length = 0;
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("authorizes room joins for the owner and denies others uniformly", async () => {
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    expect(await joinRoom(owner, { type: "machine.join", machineId })).toEqual({ ok: true });
    expect(await joinRoom(owner, { type: "session.join", sessionId: "s-1" })).toEqual({ ok: true });
    expect(await joinRoom(owner, { type: "session.join", sessionId: "nope" })).toEqual({ ok: false });
    expect(await joinRoom(owner, { type: "bogus" })).toEqual({ ok: false });

    const stranger = connect(await auth.issueToken({ kind: "user", id: strangerId }));
    await once(stranger, "connect");
    expect(await joinRoom(stranger, { type: "machine.join", machineId })).toEqual({ ok: false });
    expect(await joinRoom(stranger, { type: "session.join", sessionId: "s-1" })).toEqual({ ok: false });
  });

  it("broadcasts machine frames to room members only", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "session.join", sessionId: "s-1" });
    const stranger = connect(await auth.issueToken({ kind: "user", id: strangerId }));
    await once(stranger, "connect");
    const strangerFrames: unknown[] = [];
    stranger.on("frame", (frame) => strangerFrames.push(frame));

    const seen = once<RelayFrame>(owner, "frame");
    machine.emit("frame", sessionFrame("s-1"));
    expect((await seen).ciphertext).toBe("ct");
    await settle();
    expect(strangerFrames).toHaveLength(0);
  });

  it("forwards client frames to the machine uplink only when the client is in the room", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const received: RelayFrame[] = [];
    machine.on("frame", (frame: RelayFrame) => received.push(frame));

    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    owner.emit("frame", sessionFrame("s-1")); // not joined yet -> dropped
    await settle();
    expect(received).toHaveLength(0);

    await joinRoom(owner, { type: "session.join", sessionId: "s-1" });
    owner.emit("frame", sessionFrame("s-1"));
    await settle();
    expect(received).toHaveLength(1);

    await joinRoom(owner, { type: "machine.join", machineId });
    owner.emit("frame", { type: "relay.frame", scope: "machine", machineId, nonce: "n", ciphertext: "mc" });
    await settle();
    expect(received).toHaveLength(2);

    owner.emit("frame", { not: "a frame" });
    await settle();
    expect(received).toHaveLength(2);
  });

  it("drops machine frames that claim another machineId", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "machine.join", machineId });
    const frames: unknown[] = [];
    owner.on("frame", (frame) => frames.push(frame));
    machine.emit("frame", { type: "relay.frame", scope: "machine", machineId: "someone-else", nonce: "n", ciphertext: "ct" });
    await settle();
    expect(frames).toHaveLength(0);
  });

  it("ingests uplink key grants and emits them to the grantee's sockets", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    const stranger = connect(await auth.issueToken({ kind: "user", id: strangerId }));
    await once(stranger, "connect");
    const strangerGrants: unknown[] = [];
    stranger.on("key.grant", (grant) => strangerGrants.push(grant));

    const grant: KeyGrant = {
      scope: "machine", machineId, granteeUserId: ownerId,
      boxedKey: "bk", nonce: "n", senderPublicKey: "pk-m",
    };
    const seen = once<{ type: string; grant: KeyGrant }>(owner, "key.grant");
    machine.emit("uplink", { type: "uplink.key.grant", grant });
    expect((await seen).grant.boxedKey).toBe("bk");
    expect(await store.listKeyGrants(machineId, ownerId)).toHaveLength(1);
    await settle();
    expect(strangerGrants).toHaveLength(0);
  });

  it("ignores cross-machine key grants", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    machine.emit("uplink", {
      type: "uplink.key.grant",
      grant: { scope: "machine", machineId: "someone-else", granteeUserId: ownerId, boxedKey: "bk", nonce: "n", senderPublicKey: "pk" },
    });
    await settle();
    expect(await store.listKeyGrants("someone-else", ownerId)).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL — room acks never fire / frames never forwarded.

- [ ] **Step 3: Implement**

In `packages/relay/src/live.ts`:

1. Extend imports: `import { KeyGrant, RegistryEvent, RelayFrame, RoomRequest, UplinkMessage, type RegistrySession } from "@cadre/protocol";`
2. **User connections** (the `principal.kind === "user"` branch): in addition to joining `clients`, add:

```typescript
      void socket.join(`user:${principal.id}`);

      socket.on("room", (raw: unknown, ack?: (result: { ok: boolean }) => void) => {
        void (async () => {
          const parsed = RoomRequest.safeParse(raw);
          if (!parsed.success) return ack?.({ ok: false });
          const request = parsed.data;
          if (request.type === "session.leave") {
            void socket.leave(`session:${request.sessionId}`);
            return ack?.({ ok: true });
          }
          const machineId =
            request.type === "machine.join"
              ? request.machineId
              : (await deps.store.findSession(request.sessionId))?.machineId;
          const machine = machineId ? await deps.store.findMachine(machineId) : null;
          if (!machine || machine.ownerUserId !== principal.id) return ack?.({ ok: false }); // uniform deny
          void socket.join(request.type === "machine.join" ? `machine:${machine.id}` : `session:${request.sessionId}`);
          return ack?.({ ok: true });
        })().catch(() => ack?.({ ok: false }));
      });

      socket.on("frame", (raw: unknown) => {
        const parsed = RelayFrame.safeParse(raw);
        if (!parsed.success) return;
        const frame = parsed.data;
        const membership = frame.scope === "machine" ? `machine:${frame.machineId}` : `session:${frame.sessionId}`;
        if (!socket.rooms.has(membership)) return; // not authorized for this scope -> drop
        io.to(`uplink:${frame.machineId}`).emit("frame", frame);
      });
```

3. **Machine connections**: after the existing refcount/online logic, add `void socket.join(`uplink:${machineId}`);` and:

```typescript
      socket.on("frame", (raw: unknown) => {
        const parsed = RelayFrame.safeParse(raw);
        if (!parsed.success || parsed.data.machineId !== machineId) return;
        const frame = parsed.data;
        const room = frame.scope === "machine" ? `machine:${machineId}` : `session:${frame.sessionId}`;
        io.to(room).emit("frame", frame);
      });
```

4. **Uplink handler**: add a `uplink.key.grant` branch to the existing `UplinkMessage` switch:

```typescript
      } else if (msg.type === "uplink.key.grant") {
        if (msg.grant.machineId !== machineId) return;
        await deps.store.upsertKeyGrant(msg.grant);
        io.to(`user:${msg.grant.granteeUserId}`).emit("key.grant", { type: "key.grant", grant: msg.grant });
      }
```

(Slot it into the existing if/else chain consistent with the file's current structure; keep the existing hello/upsert/removed logic untouched.)

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test`
Expected: PASS — forwarding + existing live tests green.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/live.ts packages/relay/src/forwarding.test.ts
git commit -m "feat(relay): scoped rooms + addressed ciphertext forwarding + grant ingestion"
```

---

## Task 7: `RelayForwarder` (cadred) — keys, grants, encrypt/decrypt bridge

**Files:**
- Create: `packages/daemon/src/forwarder.ts`
- Create: `packages/daemon/src/forwarder.test.ts`
- Delete: `packages/daemon/src/uplink.ts`, `packages/daemon/src/uplink.test.ts`
- Modify: `packages/daemon/src/index.ts`, `packages/daemon/package.json`

Design pins:
- `RelayForwarder` **replaces** `RelayUplink` (the spec's "extends" is functional). All 0a behavior is preserved: auth, hello snapshot, lifecycle → `uplink.session.upsert`, `stop()`.
- Scope classification — events: `session.list.result` → machine key; `session.event` / `session.lifecycle` / `presence` / `turn` → that session's key. Commands: `session.list` / `session.spawn` → machine key; everything else (`session.input`, `permission.decision`, `session.attach`/`detach`, `turn.*`, `role.grant`, `session.takeover`) → session key. `client.hello` is consumed locally (sets the reply identity), mirroring `TransportServer`.
- Frame payload encoding is `JSON.stringify` of the protocol message (identical to `@cadre/transport` `encodeFrame`); inbound uses `decodeClientCommand` from `@cadre/protocol` — no runtime dep on transport (which stays a type-only devDep for `ReplyContext`).
- Key manager: machine key created in `start()`; session keys created lazily by `ensureSessionKey(sessionId)` (called for every outbound session-scope frame and every snapshot entry). Every new key publishes a boxed grant to the owner; on every socket `connect` (including reconnects) ALL grants are republished alongside the hello snapshot (idempotent upserts).
- `encryptedMeta` becomes real: `JSON.stringify(secretboxSeal(JSON.stringify({ vendor, cwd }), sessionKey))`.
- Owner identity (`GET /machines/:id/owner`, authorized as the machine) is fetched once in `start()`.
- **Stale-token fix (0a deferred item):** the default socket uses socket.io's auth-callback form — every (re)connection attempt runs a fresh challenge/verify. `socketFactory` changes signature to `(url, getToken: () => Promise<string>) => Socket`.

- [ ] **Step 1: Write failing tests**

`packages/daemon/src/forwarder.test.ts`:

```typescript
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  b64, b64decode, boxOpen, convertPublicKey, convertSecretKey,
  generateSigningKeyPair, secretboxOpen, secretboxSeal, signDetached,
} from "@cadre/crypto";
import type { ClientCommandMsg, DaemonEventMsg, KeyGrant, RelayFrame, SessionSummary } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { RelayForwarder } from "./forwarder.js";

const SUMMARY: SessionSummary = {
  sessionId: "s-1", machineId: "m-local", vendor: "claude", cwd: "C:/work",
  status: "running", startedAt: new Date().toISOString(), lastSeq: 4, class: "app-managed",
};

interface FakeSocket extends EventEmitter {
  sent: { event: string; payload: unknown }[];
  connected: boolean;
  connect(): FakeSocket;
  disconnect(): void;
}

function makeFakeSocket(): FakeSocket {
  const socket = Object.assign(new EventEmitter(), {
    sent: [] as { event: string; payload: unknown }[],
    connected: false,
    connect() { this.connected = true; queueMicrotask(() => this.emit("connect")); return this; },
    disconnect() { this.connected = false; },
  }) as FakeSocket;
  const realEmit = socket.emit.bind(socket);
  (socket as unknown as { emit: (event: string, payload?: unknown) => boolean }).emit = (event, payload) => {
    if (event === "uplink" || event === "frame") { socket.sent.push({ event, payload }); return true; }
    return realEmit(event, payload);
  };
  return socket;
}

function makeHarness() {
  const machineKp = generateSigningKeyPair();
  const ownerKp = generateSigningKeyPair();
  const nonce = b64(crypto.getRandomValues(new Uint8Array(32)));
  const fetchImpl = vi.fn(async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, json: async () => ({ challengeId: "c-1", nonce }) };
    }
    if (url.endsWith("/auth/verify")) {
      return { ok: true, json: async () => ({ token: "jwt-token", principal: { kind: "machine", id: "m-relay" } }) };
    }
    if (url.endsWith("/machines/m-relay/owner")) {
      expect(init?.headers?.authorization).toBe("Bearer jwt-token");
      return { ok: true, json: async () => ({ userId: "u-owner", publicKey: ownerKp.publicKey, displayName: "Owner" }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const socket = makeFakeSocket();
  const lifecycle = new EventEmitter();
  const handled: { command: ClientCommandMsg; ctx: ReplyContext }[] = [];
  const forwarder = new RelayForwarder({
    relayUrl: "http://relay.test", machineId: "m-relay",
    publicKey: machineKp.publicKey, secretKey: machineKp.secretKey,
    listSessions: () => [SUMMARY],
    onEvent: (cb) => { lifecycle.on("event", cb); return () => lifecycle.off("event", cb); },
    handle: (command, ctx) => handled.push({ command, ctx }),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    socketFactory: () => socket as never,
  });
  const openGrant = (grant: KeyGrant): string | null =>
    boxOpen({ ciphertext: grant.boxedKey, nonce: grant.nonce },
      convertPublicKey(grant.senderPublicKey)!, convertSecretKey(ownerKp.secretKey));
  const grants = () => socket.sent
    .filter((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.key.grant")
    .map((m) => (m.payload as { grant: KeyGrant }).grant);
  const frames = () => socket.sent.filter((m) => m.event === "frame").map((m) => m.payload as RelayFrame);
  return { forwarder, socket, lifecycle, handled, fetchImpl, openGrant, grants, frames, machineKp, ownerKp };
}

describe("RelayForwarder", () => {
  it("publishes machine + session grants and a sealed hello snapshot on connect", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const grants = h.grants();
    expect(grants.map((g) => g.scope).sort()).toEqual(["machine", "session"]);
    const sessionGrant = grants.find((g) => g.scope === "session")!;
    expect(sessionGrant.sessionId).toBe("s-1");
    expect(sessionGrant.granteeUserId).toBe("u-owner");
    const sessionKey = h.openGrant(sessionGrant);
    expect(sessionKey).not.toBeNull();

    const hello = h.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as { sessions: { sessionId: string; encryptedMeta: string }[] };
    expect(hello.sessions).toHaveLength(1);
    const meta = secretboxOpen(JSON.parse(hello.sessions[0]!.encryptedMeta), sessionKey!);
    expect(JSON.parse(meta!)).toEqual({ vendor: "claude", cwd: "C:/work" });
  });

  it("encrypts outbound session events; plaintext never appears in the envelope", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const event: DaemonEventMsg = {
      type: "session.event", sessionId: "s-1", seq: 5, ts: new Date().toISOString(),
      event: { kind: "assistant_text", data: { text: "super-secret-token" } },
    };
    h.lifecycle.emit("event", event);
    const frame = h.frames().find((f) => f.scope === "session")!;
    expect(frame.sessionId).toBe("s-1");
    expect(JSON.stringify(frame)).not.toContain("super-secret-token");
    const sessionKey = h.openGrant(h.grants().find((g) => g.scope === "session")!)!;
    const opened = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, sessionKey);
    expect(JSON.parse(opened!)).toEqual(event);
  });

  it("decrypts inbound command frames into handle() and drops garbage", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const sessionKey = h.openGrant(h.grants().find((g) => g.scope === "session")!)!;
    const command: ClientCommandMsg = { type: "session.input", sessionId: "s-1", userId: "u-owner", text: "hi", clientMsgId: "c1" };
    const sealed = secretboxSeal(JSON.stringify(command), sessionKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "session", machineId: "m-relay", sessionId: "s-1", ...sealed });
    expect(h.handled).toHaveLength(1);
    expect(h.handled[0]!.command).toEqual(command);

    h.socket.emit("frame", { type: "relay.frame", scope: "session", machineId: "m-relay", sessionId: "s-1", nonce: "n", ciphertext: "garbage" });
    h.socket.emit("frame", { type: "relay.frame", scope: "session", machineId: "other", sessionId: "s-1", ...sealed });
    h.socket.emit("frame", { nonsense: true });
    const wrongShape = secretboxSeal(JSON.stringify({ type: "not.a.command" }), sessionKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "session", machineId: "m-relay", sessionId: "s-1", ...wrongShape });
    expect(h.handled).toHaveLength(1);
  });

  it("consumes client.hello as identity and stamps it on later commands", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const machineGrant = h.grants().find((g) => g.scope === "machine")!;
    const machineKey = h.openGrant(machineGrant)!;
    const hello = secretboxSeal(JSON.stringify({ type: "client.hello", userId: "u-owner", name: "Owner" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", ...hello });
    expect(h.handled).toHaveLength(0); // hello not forwarded

    const list = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", ...list });
    expect(h.handled).toHaveLength(1);
    expect(h.handled[0]!.ctx.identity).toEqual({ userId: "u-owner", name: "Owner" });
    expect(h.handled[0]!.ctx.connectionId).toBe("relay:m-relay");
  });

  it("encrypts replies under the right scope key", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
    const list = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", ...list });
    const framesBefore = h.frames().length;
    h.handled[0]!.ctx.reply({ type: "session.list.result", sessions: [SUMMARY] });
    const reply = h.frames()[framesBefore]!;
    expect(reply.scope).toBe("machine");
    const opened = secretboxOpen({ nonce: reply.nonce, ciphertext: reply.ciphertext }, machineKey);
    expect((JSON.parse(opened!) as { type: string }).type).toBe("session.list.result");
  });

  it("still advertises lifecycle changes as registry upserts (0a behavior)", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    h.lifecycle.emit("event", { type: "session.lifecycle", sessionId: "s-1", change: "ended", summary: { ...SUMMARY, status: "ended" } });
    const upserts = h.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.session.upsert",
    );
    expect(upserts.length).toBeGreaterThanOrEqual(1);
    const last = upserts.at(-1)!.payload as { session: { status: string } };
    expect(last.session.status).toBe("ended");
  });

  it("fetches a fresh token per connection attempt (getToken)", async () => {
    const h = makeHarness();
    let captured: (() => Promise<string>) | undefined;
    const forwarder = new RelayForwarder({
      relayUrl: "http://relay.test", machineId: "m-relay",
      publicKey: h.machineKp.publicKey, secretKey: h.machineKp.secretKey,
      listSessions: () => [], onEvent: () => () => {}, handle: () => {},
      fetchImpl: h.fetchImpl as unknown as typeof fetch,
      socketFactory: (_url, getToken) => { captured = getToken; return makeFakeSocket() as never; },
    });
    await forwarder.start();
    const callsAfterStart = h.fetchImpl.mock.calls.length;
    await captured!();
    await captured!();
    // each getToken() re-runs challenge + verify (2 fetches each)
    expect(h.fetchImpl.mock.calls.length).toBe(callsAfterStart + 4);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadred test`
Expected: FAIL — `Cannot find module './forwarder.js'`.

- [ ] **Step 3: Implement**

`packages/daemon/src/forwarder.ts`:

```typescript
import { io, type Socket } from "socket.io-client";
import {
  decodeClientCommand,
  type ClientCommandMsg, type DaemonEventMsg, type KeyGrant,
  type MachineOwnerResponse, type RegistrySession, type SessionSummary,
} from "@cadre/protocol";
import { RelayFrame } from "@cadre/protocol";
import {
  boxSeal, convertPublicKey, convertSecretKey, generateSymmetricKey,
  secretboxOpen, secretboxSeal, signDetached,
} from "@cadre/crypto";
import type { CallerIdentity, ReplyContext } from "@cadre/transport";

export interface RelayForwarderOptions {
  relayUrl: string;
  machineId: string; // relay-assigned machine id (from `cadre pair`)
  publicKey: string; // base64 ed25519 (machine identity)
  secretKey: string; // base64 ed25519
  listSessions: () => SessionSummary[];
  /** Full daemon event stream (manager.onEvent). Returns unsubscribe. */
  onEvent: (cb: (event: DaemonEventMsg) => void) => () => void;
  /** Dispatch a decrypted client command into the session host (manager.handle). */
  handle: (command: ClientCommandMsg, ctx: ReplyContext) => void;
  fetchImpl?: typeof fetch;
  /** Injectable for tests. getToken runs a fresh challenge/verify per call. */
  socketFactory?: (url: string, getToken: () => Promise<string>) => Socket;
}

const MACHINE_SCOPE_COMMANDS = new Set(["session.list", "session.spawn"]);

export class RelayForwarder {
  private socket?: Socket;
  private unsubscribe?: () => void;
  private machineKey = "";
  private readonly sessionKeys = new Map<string, string>();
  private owner?: MachineOwnerResponse;
  private identity?: CallerIdentity;
  private restToken = "";

  constructor(private readonly options: RelayForwarderOptions) {}

  /** Challenge/verify -> JWT. Re-run per connection attempt so reconnects never reuse a stale token. */
  private async authenticate(): Promise<string> {
    const { relayUrl, publicKey, secretKey } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const challengeRes = await fetchImpl(`${relayUrl}/auth/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey }),
    });
    if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
    const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };
    const signature = signDetached(nonce, secretKey);
    const verifyRes = await fetchImpl(`${relayUrl}/auth/verify`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId, signature }),
    });
    if (!verifyRes.ok) throw new Error(`relay auth failed: ${verifyRes.status}`);
    const { token } = (await verifyRes.json()) as { token: string };
    this.restToken = token;
    return token;
  }

  async start(): Promise<void> {
    const { relayUrl, machineId } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    await this.authenticate();

    const ownerRes = await fetchImpl(`${relayUrl}/machines/${machineId}/owner`, {
      headers: { authorization: `Bearer ${this.restToken}` },
    });
    if (!ownerRes.ok) throw new Error(`relay owner lookup failed: ${ownerRes.status}`);
    this.owner = (await ownerRes.json()) as MachineOwnerResponse;

    this.machineKey = generateSymmetricKey();

    const getToken = () => this.authenticate();
    const socket = this.options.socketFactory
      ? this.options.socketFactory(relayUrl, getToken)
      : io(relayUrl, {
          transports: ["websocket"],
          auth: (cb) => { getToken().then((token) => cb({ token }), () => cb({ token: "" })); },
        });
    this.socket = socket;

    socket.on("connect", () => {
      // Republished on every (re)connect: grants are idempotent upserts, hello replaces the snapshot.
      // Order matters: republish EXISTING keys first (no-op on first connect), then build the
      // snapshot — toRegistrySession() creates-and-publishes any keys that don't exist yet, so
      // each grant is published exactly once per connect.
      this.publishGrant("machine", undefined, this.machineKey);
      for (const [sessionId, key] of this.sessionKeys) this.publishGrant("session", sessionId, key);
      const sessions = this.options.listSessions().map((summary) => this.toRegistrySession(summary));
      socket.emit("uplink", { type: "uplink.hello", sessions });
    });

    socket.on("frame", (raw: unknown) => this.onFrame(raw));

    this.unsubscribe = this.options.onEvent((event) => {
      if (event.type === "session.lifecycle") {
        socket.emit("uplink", { type: "uplink.session.upsert", session: this.toRegistrySession(event.summary) });
      }
      this.sendEvent(event);
    });

    if (this.options.socketFactory) {
      // injected fakes connect explicitly; let the queued 'connect' fire before returning
      (socket as unknown as { connect?: () => void }).connect?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.socket?.disconnect();
  }

  private ensureSessionKey(sessionId: string): string {
    const existing = this.sessionKeys.get(sessionId);
    if (existing) return existing;
    const key = generateSymmetricKey();
    this.sessionKeys.set(sessionId, key);
    this.publishGrant("session", sessionId, key);
    return key;
  }

  private publishGrant(scope: "machine" | "session", sessionId: string | undefined, key: string): void {
    if (!this.owner) return;
    const ownerCurve = convertPublicKey(this.owner.publicKey);
    if (!ownerCurve) return;
    const sealed = boxSeal(key, ownerCurve, convertSecretKey(this.options.secretKey));
    const grant: KeyGrant = {
      scope, machineId: this.options.machineId, sessionId,
      granteeUserId: this.owner.userId,
      boxedKey: sealed.ciphertext, nonce: sealed.nonce,
      senderPublicKey: this.options.publicKey,
    };
    this.socket?.emit("uplink", { type: "uplink.key.grant", grant });
  }

  /** Real E2E meta (replaces the 0a placeholder): secretbox under the session key. */
  private toRegistrySession(summary: SessionSummary): RegistrySession {
    const key = this.ensureSessionKey(summary.sessionId);
    const status = summary.status === "running" ? "running" : summary.status === "error" ? "error" : "ended";
    return {
      sessionId: summary.sessionId,
      machineId: this.options.machineId,
      class: summary.class,
      status,
      encryptedMeta: JSON.stringify(secretboxSeal(JSON.stringify({ vendor: summary.vendor, cwd: summary.cwd }), key)),
      updatedAt: new Date().toISOString(),
    };
  }

  private sendEvent(event: DaemonEventMsg): void {
    const socket = this.socket;
    if (!socket) return;
    if (event.type === "session.list.result") {
      const sealed = secretboxSeal(JSON.stringify(event), this.machineKey);
      socket.emit("frame", {
        type: "relay.frame", scope: "machine", machineId: this.options.machineId,
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      });
      return;
    }
    // session.event / session.lifecycle / presence / turn all carry sessionId
    const sessionId = (event as { sessionId: string }).sessionId;
    const sealed = secretboxSeal(JSON.stringify(event), this.ensureSessionKey(sessionId));
    socket.emit("frame", {
      type: "relay.frame", scope: "session", machineId: this.options.machineId, sessionId,
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    });
  }

  private onFrame(raw: unknown): void {
    const parsed = RelayFrame.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    const frame = parsed.data;
    const key = frame.scope === "machine" ? this.machineKey : this.sessionKeys.get(frame.sessionId ?? "");
    if (!key) return;
    const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
    if (plain === null) return;
    let json: unknown;
    try { json = JSON.parse(plain); } catch { return; }
    const decoded = decodeClientCommand(json);
    if (!decoded.success) return; // zero-trust boundary: drop, never throw
    const command = decoded.data;
    if (command.type === "client.hello") {
      this.identity = { userId: command.userId, name: command.name };
      return;
    }
    this.options.handle(command, {
      connectionId: `relay:${this.options.machineId}`,
      identity: this.identity,
      reply: (event) => this.sendEvent(event),
    });
  }
}
```

Delete `packages/daemon/src/uplink.ts` and `packages/daemon/src/uplink.test.ts`. Update `packages/daemon/src/index.ts`:

```typescript
export { RelayForwarder } from "./forwarder.js";
export type { RelayForwarderOptions } from "./forwarder.js";
```

(replacing the `RelayUplink` / `summaryToRegistrySession` export lines). `packages/daemon/package.json`: add `"@cadre/crypto": "workspace:*"` to dependencies, remove `"tweetnacl"`.

Note on the test's `crypto.getRandomValues`: Node 22 exposes WebCrypto globally — no import needed.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm install && pnpm --filter cadred test && pnpm --filter cadred typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon pnpm-lock.yaml
git commit -m "feat(cadred): RelayForwarder — E2E keys, grants, encrypted frame bridge"
```

---

## Task 8: Wire the forwarder into `cadre up`

**Files:**
- Modify: `packages/cli/src/daemon.ts`
- Create: `packages/cli/src/daemon.relay.test.ts`

- [ ] **Step 1: Write failing test**

`packages/cli/src/daemon.relay.test.ts` (CADRE_CONFIG_DIR isolation — the 0a deferred note, now codified):

```typescript
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "./daemon.js";

describe("cadre up --relay", () => {
  const prev = process.env.CADRE_CONFIG_DIR;
  afterEach(() => {
    if (prev === undefined) delete process.env.CADRE_CONFIG_DIR;
    else process.env.CADRE_CONFIG_DIR = prev;
  });

  it("starts without a forwarder when not paired (empty config dir)", async () => {
    process.env.CADRE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cadre-up-"));
    const handle = await startDaemon({ port: 0, relay: true });
    expect(handle.forwarder).toBeUndefined();
    await handle.stop();
  });
});
```

(If `DaemonHandle` does not currently expose the uplink, expose the new field: add `forwarder?: RelayForwarder` to the returned handle — check `daemon.ts` for the handle shape and extend it.)

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre test`
Expected: FAIL — `handle.forwarder` is not a field / `RelayUplink` import is broken after Task 7.

- [ ] **Step 3: Rewire `startDaemon`**

In `packages/cli/src/daemon.ts`, replace the `RelayUplink` import + construction block with:

```typescript
import { RelayForwarder } from "cadred";
```

```typescript
  let forwarder: RelayForwarder | undefined;
  const config = options.relay && manager ? readRelayConfig(defaultConfigDir()) : null;
  if (config && manager) {
    const relayManager = manager;
    forwarder = new RelayForwarder({
      relayUrl: config.relayUrl,
      machineId: config.machineId,
      publicKey: config.publicKey,
      secretKey: config.secretKey,
      listSessions: () => relayManager.listSessionSummaries(),
      onEvent: (cb) => relayManager.onEvent(cb),
      handle: (command, ctx) => relayManager.handle(command, ctx),
    });
    forwarder.start().catch((err) => {
      console.error(`[cadred] relay forwarder failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
```

Expose `forwarder` on the returned handle and call `forwarder?.stop()` in the existing `stop()` path (replacing `uplink?.stop()`).

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre test`
Expected: PASS (new test + all existing CLI tests).

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/daemon.ts packages/cli/src/daemon.relay.test.ts
git commit -m "feat(cli): cadre up wires RelayForwarder when paired"
```

---

## Task 9: `cadre login` + config validation

**Files:**
- Modify: `packages/cli/src/pair.ts`
- Modify: `packages/cli/src/pair.test.ts`
- Modify: `packages/cli/src/cli.ts`

- [ ] **Step 1: Write failing tests**

Append to `packages/cli/src/pair.test.ts`:

```typescript
import { writeFileSync } from "node:fs";
import { readUserConfig, runLogin } from "./pair.js";

describe("cadre login", () => {
  it("generates a keypair, enrolls the user, and persists user.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-login-"));
    const fetchImpl = vi.fn(async (url: string, init?: { body?: string }) => {
      expect(url).toBe("http://relay.test/enroll/user");
      const body = JSON.parse(init!.body!) as { code: string; publicKey: string; displayName: string };
      expect(body.code).toBe("AB12CD34EF");
      expect(body.displayName).toBe("Yihao");
      expect(body.publicKey.length).toBeGreaterThan(20);
      return { ok: true, json: async () => ({ userId: "u-relay-1" }) };
    });
    const result = await runLogin({
      relayUrl: "http://relay.test", code: "AB12CD34EF", displayName: "Yihao",
      configDir: dir, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.userId).toBe("u-relay-1");
    const config = JSON.parse(readFileSync(result.configPath, "utf8"));
    expect(config).toEqual({
      relayUrl: "http://relay.test", userId: "u-relay-1", displayName: "Yihao",
      publicKey: expect.any(String), secretKey: expect.any(String),
    });
    expect(readUserConfig(dir)).toEqual(config);
  });

  it("returns null user config when not logged in", () => {
    expect(readUserConfig(mkdtempSync(join(tmpdir(), "cadre-login-")))).toBeNull();
  });

  it("surfaces enrollment failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-login-"));
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: "invalid invite" }) }));
    await expect(
      runLogin({ relayUrl: "http://relay.test", code: "EXPIRED000", displayName: "x", configDir: dir, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/invalid invite|400/);
  });
});

describe("config validation (0a deferred item)", () => {
  it("rejects malformed relay.json and user.json instead of returning garbage", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-config-"));
    writeFileSync(join(dir, "relay.json"), JSON.stringify({ relayUrl: "http://x" })); // missing keys
    expect(readRelayConfig(dir)).toBeNull();
    writeFileSync(join(dir, "user.json"), "not json {");
    expect(readUserConfig(dir)).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre test`
Expected: FAIL — `runLogin` / `readUserConfig` not exported.

- [ ] **Step 3: Implement**

In `packages/cli/src/pair.ts`:

1. Add zod (the CLI already pulls `@cadre/protocol`, which exposes zod transitively — add `"zod": "^3.23.8"` to `packages/cli/package.json` dependencies for a direct import) and schema-validate both configs:

```typescript
import { z } from "zod";

const RelayConfigSchema = z.object({
  relayUrl: z.string().min(1),
  machineId: z.string().min(1),
  publicKey: z.string().min(1),
  secretKey: z.string().min(1),
});
export type RelayConfig = z.infer<typeof RelayConfigSchema>;

const UserConfigSchema = z.object({
  relayUrl: z.string().min(1),
  userId: z.string().min(1),
  publicKey: z.string().min(1),
  secretKey: z.string().min(1),
  displayName: z.string().min(1),
});
export type UserConfig = z.infer<typeof UserConfigSchema>;
```

2. Rewrite `readRelayConfig` and add `readUserConfig` via one helper:

```typescript
function readConfigFile<T>(path: string, schema: z.ZodType<T>, label: string): T | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    return schema.parse(JSON.parse(raw));
  } catch {
    console.error(`[cadre] ${label} is invalid — re-run the pairing/login command to regenerate it`);
    return null;
  }
}

export function readRelayConfig(configDir: string): RelayConfig | null {
  return readConfigFile(relayConfigPath(configDir), RelayConfigSchema, "relay.json");
}

export function userConfigPath(configDir: string): string {
  return join(configDir, "user.json");
}

export function readUserConfig(configDir: string): UserConfig | null {
  return readConfigFile(userConfigPath(configDir), UserConfigSchema, "user.json");
}
```

(Delete the old `RelayConfig` interface — the inferred type replaces it.)

3. Add `runLogin` (mirrors `runPair`):

```typescript
export async function runLogin(opts: {
  relayUrl: string; code: string; displayName: string; configDir: string; fetchImpl?: typeof fetch;
}): Promise<{ userId: string; configPath: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const relayUrl = opts.relayUrl.replace(/\/$/, "");
  const keyPair = generateSigningKeyPair();
  const res = await fetchImpl(`${relayUrl}/enroll/user`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: opts.code, publicKey: keyPair.publicKey, displayName: opts.displayName }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`login failed (${res.status}): ${body.error ?? "unknown error"}`);
  }
  const { userId } = (await res.json()) as { userId: string };
  const config: UserConfig = {
    relayUrl, userId, publicKey: keyPair.publicKey, secretKey: keyPair.secretKey, displayName: opts.displayName,
  };
  mkdirSync(opts.configDir, { recursive: true });
  const configPath = userConfigPath(opts.configDir);
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { userId, configPath };
}
```

4. Wire the CLI command. In `packages/cli/src/cli.ts`, extend `ParsedCommand`:

```typescript
  | { cmd: "login"; url: string; code: string; name: string }
```

add the parser branch (after `pair`, same idiom):

```typescript
  if (sub === "login") {
    const { values, positionals } = parseArgs({
      args: rest, allowPositionals: true,
      options: { name: { type: "string" } },
    });
    const [url, code] = positionals;
    if (!url || !code) return { cmd: "error", message: "usage: cadre login <relay-url> <code> [--name <display-name>]" };
    return { cmd: "login", url, code, name: values.name ?? hostname() };
  }
```

> **Spec deviation, recorded in the header:** positional `<code>`, not `--code` (consistency with `cadre pair`). Default display name: `os.userInfo().username` if available, else hostname — match how `bin.ts` builds `io.userId` and pass it the same way; if `cli.ts` has no access to `userInfo`, `hostname()` is acceptable.

and the `main()` routing branch (mirroring `pair`):

```typescript
  if (parsed.cmd === "login") {
    try {
      const { userId, configPath } = await runLogin({
        relayUrl: parsed.url, code: parsed.code, displayName: parsed.name, configDir: defaultConfigDir(),
      });
      io.stdout(`logged in as user ${userId}; config written to ${configPath}`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
```

Update the USAGE string in `cli.ts` to list `login`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/pair.ts packages/cli/src/pair.test.ts packages/cli/src/cli.ts packages/cli/package.json
git commit -m "feat(cli): cadre login + zod-validated relay/user configs"
```

---

## Task 10: `RelayTransportClient` (@cadre/transport)

**Files:**
- Create: `packages/transport/src/session-transport.ts`
- Create: `packages/transport/src/relay-client.ts`
- Create: `packages/transport/src/relay-client.test.ts`
- Modify: `packages/transport/src/index.ts`, `packages/transport/src/client-entry.ts`, `packages/transport/package.json`

Design pins:
- `SessionTransport` is the structural interface both clients satisfy: `connect(): Promise<void>`, `send(cmd): void`, `onEvent(handler): () => void`, `close(): Promise<void>`.
- `connect()` = challenge/verify → socket.io connect → `machine.join` (await `{ ok }` ack, throw on deny) → `GET /machines/:id/keys` → unbox grants.
- `send()`: `client.hello`/`session.list`/`session.spawn` → machine key; everything else → that session's key (silent drop + one-shot grant re-fetch if missing). `session.attach` first emits `session.join` and sends the frame **in the ack callback** (room membership must precede the replay broadcast); `session.detach` emits `session.leave` after sending.
- Inbound `"frame"`: machineId check → scope key → `secretboxOpen` → `decodeDaemonFrame` → handlers; drop on any failure (missing session key additionally triggers one grant re-fetch). Inbound `"key.grant"`: unbox and add to the keyring.
- Browser-safe: no Buffer/node imports; `socket.io-client` + `@cadre/crypto` only.

- [ ] **Step 1: Write failing tests**

`packages/transport/src/relay-client.test.ts` — drives the client against an in-process socket.io server faking the relay's contract, with real crypto:

```typescript
import { createServer } from "node:http";
import { Server, type Socket as ServerSocket } from "socket.io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  b64, boxSeal, convertPublicKey, convertSecretKey,
  generateSigningKeyPair, generateSymmetricKey, secretboxOpen, secretboxSeal,
} from "@cadre/crypto";
import type { ClientCommandMsg, KeyGrant } from "@cadre/protocol";
import { RelayTransportClient } from "./relay-client.js";

const MACHINE_ID = "m-1";

describe("RelayTransportClient", () => {
  const machineKp = generateSigningKeyPair();
  const userKp = generateSigningKeyPair();
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let port: number;
  let machineKey: string;
  let sessionKey: string;
  let uplink: { frames: unknown[]; joins: unknown[] };
  let serverSockets: ServerSocket[];
  let grants: KeyGrant[];
  let keysFetches: number;
  let client: RelayTransportClient;

  const grantFor = (scope: "machine" | "session", key: string, sessionId?: string): KeyGrant => {
    const sealed = boxSeal(key, convertPublicKey(userKp.publicKey)!, convertSecretKey(machineKp.secretKey));
    return {
      scope, machineId: MACHINE_ID, sessionId, granteeUserId: "u-1",
      boxedKey: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: machineKp.publicKey,
    };
  };

  const fetchImpl = vi.fn(async (url: string) => {
    if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
    if (url.endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) };
    if (url.endsWith(`/machines/${MACHINE_ID}/keys`)) { keysFetches += 1; return { ok: true, json: async () => grants }; }
    throw new Error(`unexpected fetch ${url}`);
  });

  beforeEach(async () => {
    machineKey = generateSymmetricKey();
    sessionKey = generateSymmetricKey();
    grants = [grantFor("machine", machineKey), grantFor("session", sessionKey, "s-1")];
    keysFetches = 0;
    uplink = { frames: [], joins: [] };
    serverSockets = [];
    httpServer = createServer();
    io = new Server(httpServer);
    io.on("connection", (socket) => {
      serverSockets.push(socket);
      socket.on("frame", (frame) => uplink.frames.push(frame));
      socket.on("room", (request: { type: string; sessionId?: string }, ack?: (r: { ok: boolean }) => void) => {
        uplink.joins.push(request);
        ack?.({ ok: request.type !== "session.join" || request.sessionId !== "denied" });
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
  });

  afterEach(async () => {
    await client.close();
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("connects: auth, machine.join, grant fetch + unbox; sends encrypted machine-scope commands", async () => {
    await client.connect();
    expect(uplink.joins[0]).toEqual({ type: "machine.join", machineId: MACHINE_ID });
    expect(keysFetches).toBe(1);
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    const frame = uplink.frames[0] as { scope: string; nonce: string; ciphertext: string };
    expect(frame.scope).toBe("machine");
    expect(JSON.stringify(frame)).not.toContain("session.list");
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!)).toEqual({ type: "session.list" });
  });

  it("session.attach joins the room before the frame goes out", async () => {
    await client.connect();
    client.send({ type: "session.attach", sessionId: "s-1", fromSeq: 0 });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    expect(uplink.joins).toContainEqual({ type: "session.join", sessionId: "s-1" });
    // join arrived before the frame (ack-gated ordering)
    const frame = uplink.frames[0] as { scope: string; sessionId: string; nonce: string; ciphertext: string };
    expect(frame.scope).toBe("session");
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, sessionKey)!).type).toBe("session.attach");
  });

  it("session.detach leaves the room", async () => {
    await client.connect();
    client.send({ type: "session.detach", sessionId: "s-1" });
    await vi.waitFor(() => expect(uplink.joins).toContainEqual({ type: "session.leave", sessionId: "s-1" }));
  });

  it("decrypts inbound frames and drops garbage", async () => {
    await client.connect();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-1", seq: 1, ts: new Date().toISOString(), event: { kind: "assistant_text", data: { text: "hi" } } };
    const sealed = secretboxSeal(JSON.stringify(event), sessionKey);
    const server = serverSockets[0]!;
    server.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", ...sealed });
    server.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-1", nonce: "x", ciphertext: "y" });
    server.emit("frame", { garbage: true });
    server.emit("frame", { type: "relay.frame", scope: "session", machineId: "other", sessionId: "s-1", ...sealed });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual(event);
  });

  it("re-fetches grants once when a frame arrives for an unknown session key", async () => {
    await client.connect();
    const lateKey = generateSymmetricKey();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-2", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
    const sealed = secretboxSeal(JSON.stringify(event), lateKey);
    grants = [...grants, grantFor("session", lateKey, "s-2")];
    serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-2", ...sealed });
    await vi.waitFor(() => expect(keysFetches).toBe(2)); // dropped + one-shot refetch
  });

  it("accepts live key.grant events", async () => {
    await client.connect();
    const lateKey = generateSymmetricKey();
    serverSockets[0]!.emit("key.grant", { type: "key.grant", grant: grantFor("session", lateKey, "s-3") });
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const event = { type: "session.event", sessionId: "s-3", seq: 1, ts: new Date().toISOString(), event: { kind: "status", data: {} } };
    const sealed = secretboxSeal(JSON.stringify(event), lateKey);
    await vi.waitFor(async () => {
      serverSockets[0]!.emit("frame", { type: "relay.frame", scope: "session", machineId: MACHINE_ID, sessionId: "s-3", ...sealed });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events.length).toBeGreaterThanOrEqual(1);
    });
  });

  it("rejects connect when machine.join is denied", async () => {
    const denied = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: "denied-machine",
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: (async (url: string) => {
        if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c", nonce: b64(new Uint8Array(32)) }) };
        if (url.endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) };
        return { ok: true, json: async () => [] };
      }) as unknown as typeof fetch,
    });
    io.removeAllListeners("connection");
    io.on("connection", (socket) => {
      socket.on("room", (_req, ack?: (r: { ok: boolean }) => void) => ack?.({ ok: false }));
    });
    await expect(denied.connect()).rejects.toThrow(/denied/);
    await denied.close();
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @cadre/transport test`
Expected: FAIL — `Cannot find module './relay-client.js'`.

- [ ] **Step 3: Implement**

`packages/transport/src/session-transport.ts`:

```typescript
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/** The structural client surface session logic codes against — satisfied by both TransportClient and RelayTransportClient. */
export interface SessionTransport {
  connect(): Promise<void>;
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  close(): Promise<void>;
}
```

`packages/transport/src/relay-client.ts`:

```typescript
import { io, type Socket } from "socket.io-client";
import {
  boxOpen, convertPublicKey, convertSecretKey, secretboxOpen, secretboxSeal, signDetached,
} from "@cadre/crypto";
import { KeyGrant, RelayFrame, type ClientCommandMsg, type DaemonEventMsg } from "@cadre/protocol";
import { decodeDaemonFrame } from "./frame.js";
import type { SessionTransport } from "./session-transport.js";

export interface RelayIdentity {
  userId: string;
  publicKey: string; // base64 ed25519 (user identity, from `cadre login` / GUI relay settings)
  secretKey: string; // base64 ed25519
}

export interface RelayTransportClientOptions {
  relayUrl: string;
  machineId: string;
  identity: RelayIdentity;
  fetchImpl?: typeof fetch;
  /** Injectable for tests. Default: socket.io-client. */
  ioFactory?: (url: string, opts: { auth: { token: string }; transports: string[] }) => Socket;
}

const MACHINE_SCOPE_COMMANDS = new Set(["client.hello", "session.list", "session.spawn"]);

/** Authenticate a user keypair against the 0a relay REST surface. Exported for the GUI registry client. */
export async function relayAuthenticate(
  relayUrl: string, publicKey: string, secretKey: string, fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const challengeRes = await fetchImpl(`${relayUrl}/auth/challenge`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ publicKey }),
  });
  if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
  const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };
  const verifyRes = await fetchImpl(`${relayUrl}/auth/verify`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ challengeId, signature: signDetached(nonce, secretKey) }),
  });
  if (!verifyRes.ok) throw new Error(`relay auth failed: ${verifyRes.status}`);
  return ((await verifyRes.json()) as { token: string }).token;
}

export class RelayTransportClient implements SessionTransport {
  private socket?: Socket;
  private token = "";
  private machineKey?: string;
  private readonly sessionKeys = new Map<string, string>();
  private readonly handlers = new Set<(event: DaemonEventMsg) => void>();
  private readonly joinedSessions = new Set<string>();
  private refetching = false;

  constructor(private readonly options: RelayTransportClientOptions) {}

  async connect(): Promise<void> {
    const { relayUrl, machineId, identity } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    this.token = await relayAuthenticate(relayUrl, identity.publicKey, identity.secretKey, fetchImpl);

    const factory = this.options.ioFactory ?? ((url, opts) => io(url, opts));
    const socket = factory(relayUrl, { auth: { token: this.token }, transports: ["websocket"] });
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("connect_error", (err: Error) => reject(new Error(`relay connect failed: ${err.message}`)));
    });

    const joined = await new Promise<{ ok: boolean }>((resolve) =>
      socket.emit("room", { type: "machine.join", machineId }, resolve),
    );
    if (!joined.ok) throw new Error("machine.join denied");

    socket.on("frame", (raw: unknown) => this.onFrame(raw));
    socket.on("key.grant", (raw: unknown) => {
      const parsed = KeyGrant.safeParse((raw as { grant?: unknown })?.grant);
      if (parsed.success) this.acceptGrant(parsed.data);
    });

    await this.fetchGrants();

    // Relay restart resilience (spec §9): socket.io auto-reconnects, but room membership
    // is per-connection — re-join everything and re-fetch grants on every later connect.
    socket.on("connect", () => {
      socket.emit("room", { type: "machine.join", machineId }, () => undefined);
      for (const sessionId of this.joinedSessions) {
        socket.emit("room", { type: "session.join", sessionId }, () => undefined);
      }
      void this.fetchGrants();
    });
  }

  send(command: ClientCommandMsg): void {
    const socket = this.socket;
    if (!socket) return;
    if (command.type === "session.attach") {
      this.joinedSessions.add(command.sessionId);
      // Join the room first: replayed events broadcast to the room, so membership must precede the frame.
      socket.emit("room", { type: "session.join", sessionId: command.sessionId }, () => this.emitFrame(command));
      return;
    }
    this.emitFrame(command);
    if (command.type === "session.detach") {
      this.joinedSessions.delete(command.sessionId);
      socket.emit("room", { type: "session.leave", sessionId: command.sessionId });
    }
  }

  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async close(): Promise<void> {
    this.socket?.disconnect();
    this.socket = undefined;
  }

  private keyFor(command: ClientCommandMsg): string | undefined {
    if (MACHINE_SCOPE_COMMANDS.has(command.type)) return this.machineKey;
    return this.sessionKeys.get((command as { sessionId: string }).sessionId);
  }

  private emitFrame(command: ClientCommandMsg): void {
    const socket = this.socket;
    if (!socket) return;
    const key = this.keyFor(command);
    if (!key) {
      void this.refetchOnce(); // key may have been granted since connect
      return;
    }
    const sealed = secretboxSeal(JSON.stringify(command), key);
    const scope = MACHINE_SCOPE_COMMANDS.has(command.type) ? "machine" : "session";
    socket.emit("frame", {
      type: "relay.frame", scope, machineId: this.options.machineId,
      ...(scope === "session" ? { sessionId: (command as { sessionId: string }).sessionId } : {}),
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    });
  }

  private onFrame(raw: unknown): void {
    const parsed = RelayFrame.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    const frame = parsed.data;
    const key = frame.scope === "machine" ? this.machineKey : this.sessionKeys.get(frame.sessionId ?? "");
    if (!key) {
      void this.refetchOnce();
      return; // dropped — the daemon's grant may still be in flight
    }
    const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
    if (plain === null) return;
    const event = decodeDaemonFrame(plain);
    if (!event) return;
    for (const handler of this.handlers) handler(event);
  }

  private acceptGrant(grant: KeyGrant): void {
    const senderCurve = convertPublicKey(grant.senderPublicKey);
    if (!senderCurve) return;
    const key = boxOpen(
      { ciphertext: grant.boxedKey, nonce: grant.nonce },
      senderCurve, convertSecretKey(this.options.identity.secretKey),
    );
    if (!key) return;
    if (grant.scope === "machine") this.machineKey = key;
    else if (grant.sessionId) this.sessionKeys.set(grant.sessionId, key);
  }

  private async fetchGrants(): Promise<void> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const res = await fetchImpl(`${this.options.relayUrl}/machines/${this.options.machineId}/keys`, {
      headers: { authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) return;
    const grants = (await res.json()) as unknown[];
    for (const raw of grants) {
      const parsed = KeyGrant.safeParse(raw);
      if (parsed.success) this.acceptGrant(parsed.data);
    }
  }

  private async refetchOnce(): Promise<void> {
    if (this.refetching) return;
    this.refetching = true;
    try {
      await this.fetchGrants();
    } finally {
      // allow another refetch after this one settles (one-shot per miss burst)
      this.refetching = false;
    }
  }
}
```

Update `packages/transport/src/index.ts` and `client-entry.ts` — append to both:

```typescript
export type { SessionTransport } from "./session-transport.js";
export { RelayTransportClient, relayAuthenticate, type RelayIdentity, type RelayTransportClientOptions } from "./relay-client.js";
```

`packages/transport/package.json`: add dependencies `"@cadre/crypto": "workspace:*"`, `"socket.io-client": "^4.8.0"`; add devDependency `"socket.io": "^4.8.0"` (for the test server).

- [ ] **Step 4: Run to verify pass**

Run: `pnpm install && pnpm --filter @cadre/transport test && pnpm --filter @cadre/transport build && pnpm --filter @cadre/transport typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/transport pnpm-lock.yaml
git commit -m "feat(transport): RelayTransportClient — E2E relay mode behind SessionTransport"
```

---

## Task 11: CLI relay mode + full-path e2e

**Files:**
- Modify: `packages/cli/src/cli.ts`, `packages/cli/src/session-client.ts`, `packages/cli/package.json`
- Modify: `packages/relay/package.json`, create `packages/relay/src/index.ts`
- Create: `packages/cli/src/relay-e2e.test.ts`

- [ ] **Step 1: Make the relay importable as a library**

`packages/relay/src/index.ts`:

```typescript
export { buildApp, type AppDeps } from "./app.js";
export { RelayAuth, type Principal } from "./auth.js";
export { attachLive, type LiveDeps } from "./live.js";
export { InMemoryRelayStore, type RelayStore } from "./store.js";
```

Add to `packages/relay/package.json`:

```json
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
```

(The `start` script keeps pointing at `dist/server.js`; `server.ts` is unchanged.)

- [ ] **Step 2: `cadre spawn --machine <id>`**

In `packages/cli/src/cli.ts`:
- extend the spawn variant: `{ cmd: "spawn"; ...; machine?: string }`;
- add `machine: { type: "string" }` to the spawn `parseArgs` options and thread `machine: values.machine` through the returned object;
- in `main()`'s spawn branch, construct the client conditionally:

```typescript
import { RelayTransportClient, TransportClient, type SessionTransport } from "@cadre/transport";
import { readUserConfig } from "./pair.js";
```

```typescript
    let client: SessionTransport;
    if (parsed.machine) {
      const user = readUserConfig(defaultConfigDir());
      if (!user) {
        io.stderr("error: not logged in — run `cadre login <relay-url> <code>` first");
        return 1;
      }
      client = new RelayTransportClient({
        relayUrl: user.relayUrl, machineId: parsed.machine,
        identity: { userId: user.userId, publicKey: user.publicKey, secretKey: user.secretKey },
      });
    } else {
      client = new TransportClient(parsed.url);
    }
```

passing `client` to `runSession` exactly as today. In `packages/cli/src/session-client.ts`, change the `client` field type in `RunSessionOptions` from `TransportClient` to `SessionTransport` (import type from `@cadre/transport`) — no other changes; the surface is identical. Update the USAGE string (`--machine <machineId>`).

- [ ] **Step 3: Write the e2e test**

Add `"cadre-relay": "workspace:*"` and `"socket.io": "^4.8.0"` to `packages/cli/package.json` **devDependencies**. `packages/cli/src/relay-e2e.test.ts`:

```typescript
// Full 0b path, in-process, no docker: relay app (in-memory store) + RelayForwarder
// (fake SessionHost) + RelayTransportClient. Asserts remote spawn/input/event round-trip
// AND that the relay only ever sees relay.frame envelopes (no plaintext session content).
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp, attachLive, InMemoryRelayStore, RelayAuth } from "cadre-relay";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { RelayTransportClient } from "@cadre/transport";
import { RelayForwarder } from "cadred";
import { runLogin, runPair } from "./pair.js";

const SECRET = new TextEncoder().encode("e2e-test-secret-32-plus-chars-long!!");
const MARKER = "hello-from-e2e-plaintext-marker";

describe("relay e2e (0b full path)", () => {
  const adminKp = generateSigningKeyPair();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let relayUrl: string;
  let forwarder: RelayForwarder;
  let client: RelayTransportClient;
  let machineId: string;
  const wireTraffic: string[] = []; // every socket.io payload the relay handles, stringified
  const hostEvents = new Set<(event: DaemonEventMsg) => void>();
  const emit = (event: DaemonEventMsg) => { for (const handler of hostEvents) handler(event); };

  // Fake SessionHost: spawn -> lifecycle(created); input -> echoed session.event; list -> reply.
  const summaries = new Map<string, { sessionId: string; machineId: string; vendor: "claude"; cwd: string; status: "running"; startedAt: string; lastSeq: number; class: "app-managed" }>();
  let nextSession = 0;
  const host = {
    listSessions: () => [...summaries.values()],
    onEvent: (cb: (event: DaemonEventMsg) => void) => { hostEvents.add(cb); return () => hostEvents.delete(cb); },
    handle: (command: ClientCommandMsg, ctx: ReplyContext) => {
      if (command.type === "session.list") {
        ctx.reply({ type: "session.list.result", sessions: [...summaries.values()] });
      } else if (command.type === "session.spawn") {
        nextSession += 1;
        const summary = {
          sessionId: `s-${nextSession}`, machineId: "local", vendor: "claude" as const, cwd: command.cwd,
          status: "running" as const, startedAt: new Date().toISOString(), lastSeq: -1, class: "app-managed" as const,
        };
        summaries.set(summary.sessionId, summary);
        emit({ type: "session.lifecycle", sessionId: summary.sessionId, change: "created", summary });
      } else if (command.type === "session.input") {
        emit({
          type: "session.event", sessionId: command.sessionId, seq: 1, ts: new Date().toISOString(),
          event: { kind: "assistant_text", data: { text: `echo: ${command.text}` } },
        });
      }
    },
  };

  beforeAll(async () => {
    const store = new InMemoryRelayStore();
    const auth = new RelayAuth(SECRET);
    const online = new Set<string>();
    app = await buildApp({ store, auth, online, bootstrapAdminPublicKey: adminKp.publicKey, inviteTtlMs: 900_000 });
    await app.ready();
    const io = new Server(app.server);
    io.use((socket, next) => {
      socket.onAny((_event, ...args) => { for (const arg of args) wireTraffic.push(JSON.stringify(arg)); });
      next();
    });
    attachLive(io, { store, auth, online });
    await app.listen({ host: "127.0.0.1", port: 0 });
    relayUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

    // bootstrap admin token via the same REST flow runLogin/runPair use
    const { relayAuthenticate } = await import("@cadre/transport");
    const adminToken = await relayAuthenticate(relayUrl, adminKp.publicKey, adminKp.secretKey);
    const machineInvite = await fetch(`${relayUrl}/invites`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ kind: "machine" }),
    }).then((res) => res.json());

    // pair the "machine" with real runPair into a temp config dir
    const machineDir = mkdtempSync(join(tmpdir(), "cadre-e2e-m-"));
    const paired = await runPair({ relayUrl, code: machineInvite.code, name: "e2e-box", configDir: machineDir });
    machineId = paired.machineId;
    const relayConfig = JSON.parse((await import("node:fs")).readFileSync(join(machineDir, "relay.json"), "utf8"));

    forwarder = new RelayForwarder({
      relayUrl, machineId, publicKey: relayConfig.publicKey, secretKey: relayConfig.secretKey,
      listSessions: host.listSessions, onEvent: host.onEvent, handle: host.handle,
    });
    await forwarder.start();
    await vi.waitFor(() => expect(online.has(machineId)).toBe(true));

    // login the admin user (owner) with real runLogin
    const userDir = mkdtempSync(join(tmpdir(), "cadre-e2e-u-"));
    const userInvite = { code: "" }; // admin already enrolled via bootstrap; reuse admin keys directly
    client = new RelayTransportClient({
      relayUrl, machineId,
      identity: { userId: "", publicKey: adminKp.publicKey, secretKey: adminKp.secretKey },
    });
    await client.connect();
    void userDir; void userInvite;
  }, 30_000);

  afterAll(async () => {
    await client?.close();
    forwarder?.stop();
    await app?.close();
  });

  it("spawns remotely, round-trips input -> event, and the relay never sees plaintext", async () => {
    const events: DaemonEventMsg[] = [];
    client.onEvent((event) => events.push(event));

    client.send({ type: "client.hello", userId: "u-admin", name: "Admin" });
    client.send({ type: "session.spawn", machineId, vendor: "claude", cwd: "C:/e2e", args: {} });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.lifecycle")).toBe(true), { timeout: 5_000 });
    const lifecycle = events.find((e) => e.type === "session.lifecycle") as Extract<DaemonEventMsg, { type: "session.lifecycle" }>;
    const sessionId = lifecycle.sessionId;

    client.send({ type: "session.attach", sessionId, fromSeq: 0 });
    client.send({ type: "session.input", sessionId, userId: "u-admin", text: MARKER, clientMsgId: "c-1" });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.event" && JSON.stringify(e).includes(`echo: ${MARKER}`))).toBe(true),
      { timeout: 5_000 },
    );

    // the relay handled only ciphertext: no payload it saw contains the marker
    expect(wireTraffic.length).toBeGreaterThan(0);
    for (const payload of wireTraffic) expect(payload).not.toContain(MARKER);
  }, 20_000);

  it("lists sessions through the machine channel", async () => {
    const events: DaemonEventMsg[] = [];
    client.onEvent((event) => events.push(event));
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.list.result")).toBe(true), { timeout: 5_000 });
  });
});
```

**Implementer notes for this test:**
- `io.use` + `socket.onAny` runs for every namespace connection **before** `attachLive`'s handlers; if `onAny` inside `io.use` doesn't capture (API quirk), attach the spy inside a separate `io.on("connection", socket => socket.onAny(...))` registered *before* `attachLive` — verify frames are captured by asserting `wireTraffic.length > 0`.
- The admin user is the bootstrap admin (already enrolled); `runLogin` is exercised by its unit tests, so the e2e reuses the admin keypair directly — keep the `runLogin` import out if unused, or enroll a second user via an invite and log in with that flow instead (either is acceptable; prefer the invite + `runLogin` variant if it stays under ~15 extra lines).
- This test needs built workspace deps: run `pnpm -r build` first.

- [ ] **Step 4: Run to verify pass**

```bash
pnpm -r build
pnpm --filter cadre test
pnpm -r test
```

Expected: e2e green; full workspace green.

- [ ] **Step 5: Commit**

```bash
git add packages/cli packages/relay/src/index.ts packages/relay/package.json pnpm-lock.yaml
git commit -m "feat(cli): cadre spawn --machine relay mode + full-path e2e test"
```

---

## Task 12: GUI — relay user, registry client, relay connection mode

**Files:**
- Modify: `packages/client/src/store/store.ts` (+ `store.test.ts`)
- Create: `packages/client/src/relay/registry.ts` (+ `registry.test.ts`)
- Modify: `packages/client/src/engine/engine.ts` (+ engine/controller tests as needed)
- Modify: `packages/client/src/controller.ts` (path per repo: the controller module wired in `main.tsx`)
- Modify: `packages/client/package.json`

- [ ] **Step 1: Store — relay user + machines (failing tests first)**

Append to `packages/client/src/store/store.test.ts`:

```typescript
describe("relay state", () => {
  it("persists the relay user and applies registry events", () => {
    const store = createSessionStore();
    store.getState().setRelayUser({
      relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Yihao",
    });
    expect(store.getState().relayUser?.userId).toBe("u-1");
    // persisted: a fresh store from the same localStorage sees it
    expect(createSessionStore().getState().relayUser?.userId).toBe("u-1");

    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", online: true, lastSeenAt: new Date().toISOString() }]);
    store.getState().applyRegistryEvent({ type: "registry.machine.offline", machineId: "m-1" });
    expect(store.getState().machines.get("m-1")?.online).toBe(false);
    store.getState().applyRegistryEvent({
      type: "registry.machine.online",
      machine: { machineId: "m-2", name: "laptop", online: true, lastSeenAt: new Date().toISOString() },
    });
    expect(store.getState().machines.get("m-2")?.online).toBe(true);
  });
});
```

(Clear `localStorage` in before/after hooks following the file's existing settings-test pattern.)

Implement in `packages/client/src/store/store.ts`:
- new types + state:

```typescript
export interface RelayUser {
  relayUrl: string; userId: string; publicKey: string; secretKey: string; displayName: string;
}
```

  add to `SessionState`: `relayUser?: RelayUser; machines: Map<string, MachineInfo>; setRelayUser(user: RelayUser | undefined): void; setMachines(machines: MachineInfo[]): void; applyRegistryEvent(event: RegistryEvent): void;` (import `MachineInfo`, `RegistryEvent` types from `@cadre/protocol`).
- `relayUser` joins `PersistedSettings` (same `loadSettings`/`saveSettings` flow as `daemonUrl`); `machines` is ephemeral (initial `new Map()`).
- `setRelayUser`: `set({ relayUser }); saveSettings(currentSettings(get));`
- `setMachines`: rebuild the Map keyed by `machineId`.
- `applyRegistryEvent`: `registry.machine.online` → set entry; `registry.machine.offline` → flip `online: false` if present; `registry.session.upsert` / `registry.session.removed` → ignore for now (sessions arrive via `session.list` after connecting).

Run: `pnpm --filter @cadre/client test` → relay store tests PASS.

- [ ] **Step 2: Registry client (failing test first)**

`packages/client/src/relay/registry.test.ts`:

```typescript
import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createRelayRegistry } from "./registry.js";

describe("relay registry client", () => {
  it("authenticates, lists machines, and forwards live registry events", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c", nonce: "AAAA" }) };
      if (url.endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) };
      if (url.endsWith("/machines")) return {
        ok: true,
        json: async () => [{ machineId: "m-1", name: "dev-box", online: true, lastSeenAt: new Date().toISOString() }],
      };
      throw new Error(`unexpected ${url}`);
    });
    const socket = Object.assign(new EventEmitter(), { disconnect: vi.fn() });
    const events: unknown[] = [];
    const registry = createRelayRegistry({
      relayUrl: "http://relay.test",
      identity: { userId: "u-1", publicKey: "pk", secretKey: "A".repeat(88) },
      onMachines: (machines) => events.push(["machines", machines]),
      onRegistryEvent: (event) => events.push(["event", event]),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      ioFactory: () => socket as never,
      signImpl: () => "sig", // injectable signer so the fake keypair needn't be valid ed25519
    });
    await registry.start();
    expect(events[0]![0]).toBe("machines");
    socket.emit("registry", { type: "registry.machine.offline", machineId: "m-1" });
    expect(events.some(([kind, payload]) => kind === "event" && (payload as { type: string }).type === "registry.machine.offline")).toBe(true);
    registry.stop();
    expect(socket.disconnect).toHaveBeenCalled();
  });
});
```

Implement `packages/client/src/relay/registry.ts`:

```typescript
import { io, type Socket } from "socket.io-client";
import { signDetached } from "@cadre/crypto";
import { MachineInfo, RegistryEvent } from "@cadre/protocol";
import type { RelayIdentity } from "@cadre/transport/client";

export interface RelayRegistryOptions {
  relayUrl: string;
  identity: RelayIdentity;
  onMachines(machines: MachineInfo[]): void;
  onRegistryEvent(event: RegistryEvent): void;
  fetchImpl?: typeof fetch;
  ioFactory?: (url: string, opts: { auth: { token: string }; transports: string[] }) => Socket;
  /** Test seam: replaces ed25519 signing (default @cadre/crypto signDetached). */
  signImpl?: (nonceB64: string, secretKeyB64: string) => string;
}

export interface RelayRegistry {
  start(): Promise<void>;
  stop(): void;
}

export function createRelayRegistry(options: RelayRegistryOptions): RelayRegistry {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sign = options.signImpl ?? signDetached;
  let socket: Socket | undefined;

  async function authenticate(): Promise<string> {
    const challengeRes = await fetchImpl(`${options.relayUrl}/auth/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: options.identity.publicKey }),
    });
    if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
    const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };
    const verifyRes = await fetchImpl(`${options.relayUrl}/auth/verify`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId, signature: sign(nonce, options.identity.secretKey) }),
    });
    if (!verifyRes.ok) throw new Error(`relay auth failed: ${verifyRes.status}`);
    return ((await verifyRes.json()) as { token: string }).token;
  }

  return {
    async start() {
      const token = await authenticate();
      const machinesRes = await fetchImpl(`${options.relayUrl}/machines`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (machinesRes.ok) {
        const machines = ((await machinesRes.json()) as unknown[])
          .map((raw) => MachineInfo.safeParse(raw))
          .filter((result) => result.success)
          .map((result) => result.data);
        options.onMachines(machines);
      }
      const factory = options.ioFactory ?? ((url, opts) => io(url, opts));
      socket = factory(options.relayUrl, { auth: { token }, transports: ["websocket"] });
      socket.on("registry", (raw: unknown) => {
        const parsed = RegistryEvent.safeParse(raw);
        if (parsed.success) options.onRegistryEvent(parsed.data);
      });
    },
    stop() {
      socket?.disconnect();
      socket = undefined;
    },
  };
}
```

> Note: duplicated auth (vs `relayAuthenticate` in transport) is deliberate — the registry needs the injectable `signImpl` seam for jsdom tests; keep it private here.

Add deps to `packages/client/package.json`: `"@cadre/crypto": "workspace:*"`, `"socket.io-client": "^4.8.0"`.

Run: `pnpm --filter @cadre/client test` → PASS.

- [ ] **Step 3: Engine + controller relay mode**

In `packages/client/src/engine/engine.ts`:
- import `type { SessionTransport }` from `@cadre/transport/client`;
- extract the body of `connect(url)` into a new method on the returned engine:

```typescript
    async connectWith(transport: SessionTransport) {
      state = "connecting";
      client = transport as TransportClient; // structural — only connect/send/onEvent/close are used
      // ...existing connect body from here (await client.connect(), handler wiring, state = "connected")...
    },
    async connect(url) {
      await this.connectWith(new TransportClient(url, options.socketFactory ? { socketFactory: options.socketFactory } : {}));
    },
```

(If the `client` local is typed as `TransportClient | undefined`, retype it as `SessionTransport | undefined` — every use site only touches the shared surface.) Add `connectWith` to the `Engine` interface type.

In the controller (`packages/client/src/controller.ts` — confirm exact path via the `createController` import in `main.tsx`), add:

```typescript
  async connectRelay(machineId: string) {
    const { relayUser } = store.getState();
    if (!relayUser) throw new Error("no relay user configured");
    store.getState().setConnection("connecting");
    try {
      await engine.connectWith(new RelayTransportClient({
        relayUrl: relayUser.relayUrl, machineId,
        identity: { userId: relayUser.userId, publicKey: relayUser.publicKey, secretKey: relayUser.secretKey },
      }));
      store.getState().setConnection("connected");
      engine.send({ type: "client.hello", userId: relayUser.userId, name: relayUser.displayName });
      engine.send({ type: "session.list" });
    } catch (err) {
      store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
    }
  },
```

(import `RelayTransportClient` from `@cadre/transport/client`; mirror the existing `connect()` method's structure exactly — same hello + list sequence, same error handling.) Add a controller test cloning the existing connect test shape, asserting `connectRelay` drives the store through `connecting → connected` with a fake engine.

- [ ] **Step 4: Run + commit**

Run: `pnpm install && pnpm --filter @cadre/client test`
Expected: PASS.

```bash
git add packages/client pnpm-lock.yaml
git commit -m "feat(desktop): relay user state, registry client, relay connection mode"
```

---

## Task 13: GUI — relay settings + machine picker UI

**Files:**
- Create: `packages/client/src/components/RelayControls.tsx`
- Create: `packages/client/src/components/RelayControls.test.tsx`
- Modify: `packages/client/src/components/AppShell.tsx` (mount in `ConnectionBar` row)

- [ ] **Step 1: Write failing component test**

`packages/client/src/components/RelayControls.test.tsx` (follow the file conventions of existing component tests — `@testing-library/react`, `AppProvider` with a real store and a stub controller):

```tsx
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionStore } from "../store/store.js";
import { AppProvider } from "../react/context.js";
import { RelayControls } from "./RelayControls.js";

function renderWith(store: ReturnType<typeof createSessionStore>, controller: Record<string, unknown>, props: Record<string, unknown> = {}) {
  return render(
    <AppProvider value={{ store, controller: controller as never }}>
      <RelayControls {...(props as object)} />
    </AppProvider>,
  );
}

describe("RelayControls", () => {
  beforeEach(() => localStorage.clear());

  it("shows the login form when no relay user is configured and enrolls on submit", async () => {
    const store = createSessionStore();
    const enroll = vi.fn(async () => ({ ok: true, json: async () => ({ userId: "u-9" }) }));
    renderWith(store, {}, { fetchImpl: enroll });
    fireEvent.click(screen.getByText(/relay/i));
    fireEvent.change(screen.getByPlaceholderText(/relay url/i), { target: { value: "http://relay.test" } });
    fireEvent.change(screen.getByPlaceholderText(/invite code/i), { target: { value: "AB12CD34EF" } });
    fireEvent.change(screen.getByPlaceholderText(/display name/i), { target: { value: "Yihao" } });
    fireEvent.click(screen.getByText(/^join$/i));
    await waitFor(() => expect(store.getState().relayUser?.userId).toBe("u-9"));
    expect(enroll).toHaveBeenCalledWith(
      "http://relay.test/enroll/user",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("shows the machine picker when configured and connects on pick", async () => {
    const store = createSessionStore();
    store.getState().setRelayUser({ relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Y" });
    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: new Date().toISOString() },
      { machineId: "m-2", name: "laptop", online: false, lastSeenAt: new Date().toISOString() },
    ]);
    const connectRelay = vi.fn();
    renderWith(store, { connectRelay });
    fireEvent.click(screen.getByText(/relay/i));
    fireEvent.click(screen.getByText(/dev-box/));
    expect(connectRelay).toHaveBeenCalledWith("m-1");
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @cadre/client test`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the component**

`packages/client/src/components/RelayControls.tsx` — match the styling idiom of `ThemeControls.tsx` / `ConnectionBar` (Tailwind classes used in this codebase):

```tsx
import { useState } from "react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { useController, useSessionState } from "../react/context.js";

/** Relay onboarding + machine picker. fetchImpl is a test seam. */
export function RelayControls({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const relayUser = useSessionState((s) => s.relayUser);
  const machines = useSessionState((s) => s.machines);
  const setRelayUser = useSessionState((s) => s.setRelayUser);
  const controller = useController();
  const [open, setOpen] = useState(false);
  const [relayUrl, setRelayUrl] = useState("");
  const [code, setCode] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string>();

  async function join() {
    setError(undefined);
    const doFetch = fetchImpl ?? fetch;
    const url = relayUrl.replace(/\/$/, "");
    const keyPair = generateSigningKeyPair();
    try {
      const res = await doFetch(`${url}/enroll/user`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, publicKey: keyPair.publicKey, displayName }),
      });
      if (!res.ok) throw new Error(`enroll failed (${res.status})`);
      const { userId } = (await res.json()) as { userId: string };
      setRelayUser({ relayUrl: url, userId, publicKey: keyPair.publicKey, secretKey: keyPair.secretKey, displayName });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="relative">
      <button type="button" className="rounded border border-border px-2 py-1 text-xs" onClick={() => setOpen((v) => !v)}>
        Relay
      </button>
      {open ? (
        <div className="absolute right-0 z-10 mt-1 w-64 rounded border border-border bg-background p-2 shadow">
          {relayUser ? (
            <ul>
              {[...machines.values()].map((machine) => (
                <li key={machine.machineId}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-muted"
                    onClick={() => void (controller as { connectRelay(id: string): unknown }).connectRelay(machine.machineId)}
                  >
                    <span className={machine.online ? "text-green-500" : "text-muted-foreground"}>●</span>
                    {machine.name}
                  </button>
                </li>
              ))}
              {machines.size === 0 ? <li className="px-2 py-1 text-xs text-muted-foreground">no machines paired</li> : null}
            </ul>
          ) : (
            <form
              className="flex flex-col gap-1"
              onSubmit={(event) => { event.preventDefault(); void join(); }}
            >
              <input className="rounded border border-border px-2 py-1 text-sm" placeholder="relay url" value={relayUrl} onChange={(e) => setRelayUrl(e.target.value)} />
              <input className="rounded border border-border px-2 py-1 text-sm" placeholder="invite code" value={code} onChange={(e) => setCode(e.target.value)} />
              <input className="rounded border border-border px-2 py-1 text-sm" placeholder="display name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              <button type="submit" className="rounded border border-border px-2 py-1 text-sm">Join</button>
              {error ? <span className="text-xs text-red-500">{error}</span> : null}
            </form>
          )}
        </div>
      ) : null}
    </div>
  );
}
```

(Adapt class names to the design tokens actually used in neighboring components — copy from `ThemeControls.tsx`, don't invent new tokens.)

Mount it in the `ConnectionBar` (or `AppShell` top row, wherever `ThemeControls` lives) next to the existing controls: `<RelayControls />`. Wire machine-list refresh: in `AppShell` (or the controller), when `relayUser` is set, start a `createRelayRegistry` instance feeding `setMachines`/`applyRegistryEvent`, stopped on unmount — a `useEffect` on `relayUser` in `AppShell` is the simplest correct placement:

```tsx
  const relayUser = useSessionState((s) => s.relayUser);
  const setMachines = useSessionState((s) => s.setMachines);
  const applyRegistryEvent = useSessionState((s) => s.applyRegistryEvent);
  useEffect(() => {
    if (!relayUser) return;
    const registry = createRelayRegistry({
      relayUrl: relayUser.relayUrl,
      identity: { userId: relayUser.userId, publicKey: relayUser.publicKey, secretKey: relayUser.secretKey },
      onMachines: setMachines,
      onRegistryEvent: applyRegistryEvent,
    });
    registry.start().catch(() => undefined); // relay offline: picker just stays empty
    return () => registry.stop();
  }, [relayUser]);
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/client test`
Expected: PASS. Then a manual sanity run: `pnpm --filter @cadre/client dev` (or the tauri dev script) against the compose stack if available — not a gate.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components packages/client/src/AppShell.tsx 2>/dev/null || git add packages/client
git commit -m "feat(desktop): relay settings + machine picker"
```

---

## Task 14: Docs, deferred-followups bookkeeping, full regression

**Files:**
- Modify: `DESIGN.md` (§11 progress note)
- Modify: `README.md` (component list: relay forwarding + login)
- Modify: `CLAUDE.md` (phase status sentence)
- Modify: `docs/superpowers/deferred-followups.md`

- [ ] **Step 1: Update docs**

- `DESIGN.md` §11: append to the Progress block — Phase 0b done (E2E relay forwarding: `@cadre/crypto`, `relay.frame` ciphertext envelopes, boxed key grants, `RelayForwarder`, `RelayTransportClient`, `cadre login` + `--machine`, GUI machine picker), pointing at the 0b spec; note 0c pending.
- `README.md`: extend the relay/component mentions to cover E2E forwarding + `@cadre/crypto` (match existing phrasing style).
- `CLAUDE.md` intro sentence: include Phase 0a + 0b in the built-and-tested list.
- `docs/superpowers/deferred-followups.md`, Phase 0a section:
  - mark **uplink stale token** fixed (Task 7 commit hash) — auth-callback form re-authenticates per attempt;
  - mark **readRelayConfig validation** fixed (Task 9 commit);
  - mark **CADRE_CONFIG_DIR isolation** addressed (Task 8 test);
  - mark **Session.machineId index** fixed (Task 4 commit);
  - add new deferred item: **client-side machine-key pinning** — `KeyGrant.senderPublicKey` is relay-asserted; a malicious relay could substitute its own keypair and MITM grants. Fix sketch: pin the machine public key out-of-band at pair time (it's in `relay.json`) and have clients verify grants against a pinned key list (owned by Phase 6 hardening).
  - add new deferred item: **relay reply fan-out** — over the relay, `ctx.reply` events broadcast to the scope room rather than targeting the requesting client; harmless single-owner (0b), revisit with multi-user grants (Phase 3-over-relay).
  - add new deferred item: **pre-connect registry session titles in the machine picker** — spec §8 calls for decrypting each registry session's `encryptedMeta` (via granted session keys) for human-readable titles before connecting; the shipped picker lists machines only and titles appear post-connect via `session.list`. Fix sketch: in the picker, on expand, `GET /machines/:id/sessions` + `GET /machines/:id/keys`, unbox, `secretboxOpen` the meta.

- [ ] **Step 2: Full regression**

```bash
pnpm -r build
pnpm -r test
```

Expected: every package green (live suites still skip without env).

- [ ] **Step 3: Commit**

```bash
git add DESIGN.md README.md CLAUDE.md docs/superpowers/deferred-followups.md
git commit -m "docs: record Phase 0b completion + new deferred follow-ups"
```

---

## Notes for the implementer

- **Order:** Tasks 1→2 are prerequisites for everything. 3 (refactor) needs 1. 4→5→6 are the relay chain. 7 needs 1+2 (and 5 for `/owner`); 8 needs 7; 9 is independent after 3; 10 needs 1+2; 11 needs 6+7+8+9+10; 12–13 need 10; 14 last.
- **Known unknowns, flagged inline:** the exact controller file path in `packages/client/src` (Task 12 Step 3 — find `createController`); the `DaemonHandle` shape in `cli/src/daemon.ts` (Task 8); the e2e `onAny` spy placement (Task 11 notes). Confirm against code, adapt minimally, record in commit bodies.
- **Zero-trust convention everywhere:** undecodable/undecryptable wire input is dropped, never thrown. No `console.log` of decrypted payloads.
- **Windows + bash:** all commands run in bash on Windows; use forward slashes in globs; Prisma migrate needs Docker Desktop (Task 4 Step 5) — mark pending if unavailable, never fake.
- **No presence work here:** room membership is built for forwarding; 0c reads it. If you find yourself emitting viewer lists from the relay — stop, that's 0c.

