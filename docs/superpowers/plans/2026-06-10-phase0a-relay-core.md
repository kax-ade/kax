# Phase 0a — Relay Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the `cadre-relay` service skeleton — keypair identities, challenge/response auth, invite/pairing enrollment, machine & session registry — plus the daemon uplink and `cadre pair`, per `docs/superpowers/specs/2026-06-10-phase0a-relay-core-design.md`.

**Architecture:** New `packages/relay` service (Fastify REST + socket.io live layer) with a `RelayStore` interface (in-memory impl for unit tests, Prisma/Postgres impl for production). `cadred` gains a `RelayUplink` subsystem (socket.io-client, follows the MirrorDiscovery construction pattern); the CLI gains `cadre pair`. All message shapes land in `@cadre/protocol` first (zod, Phase 3 pattern). Deployment via root `deploy/docker-compose.yml` (relay, coturn, postgres, redis).

**Tech Stack:** Node 22, TypeScript, zod ^3.23.8, Fastify, socket.io / socket.io-client, Prisma (+ @prisma/client), tweetnacl (ed25519), jose (JWT HS256), vitest. pnpm workspace; tests per package via `pnpm --filter <pkg> test`; live tests gated `CADRE_LIVE_RELAY=1` with `describe.skipIf` (the `CADRE_LIVE_ADAPTER` convention).

**Conventions (from repo survey):**
- Schemas: zod object + `z.literal` type tag + `export type X = z.infer<typeof X>` in `packages/protocol/src/*.ts`, re-exported from `index.ts`; tests assert `parse(cmd)).toEqual(cmd)` and rejection via `safeParse(...).success === false`.
- Daemon subsystems are constructed in `packages/cli/src/host.ts` (`createSessionHostHandle()`) and started alongside `SessionManager`; lifecycle events flow through `manager.onEvent(handler)` as `DaemonEventMsg`.
- CLI uses Node `util.parseArgs` in `packages/cli/src/cli.ts` (`ParsedCommand` union) — no CLI framework.
- No root eslint/prettier; tsconfigs extend `tsconfig.base.json`; `"engines": { "node": ">=22" }`.

---

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `packages/protocol/src/relay.ts` | Create | All relay REST/socket message schemas (auth, enroll, invites, registry events, uplink messages). |
| `packages/protocol/src/relay.test.ts` | Create | Accept/reject tests for the above. |
| `packages/protocol/src/index.ts` | Modify | Re-export `relay.ts`. |
| `packages/relay/package.json` | Modify | Real deps/scripts (stub exists). |
| `packages/relay/tsconfig.json`, `vitest.config.ts` | Create | Standard package config. |
| `packages/relay/prisma/schema.prisma` | Create | User/Machine/Invite/Session models. |
| `packages/relay/src/store.ts` | Create | `RelayStore` interface + `InMemoryRelayStore`. |
| `packages/relay/src/store-prisma.ts` | Create | `PrismaRelayStore` (thin mapping). |
| `packages/relay/src/crypto.ts` | Create | nacl verify helper + base64 codecs + invite-code gen. |
| `packages/relay/src/auth.ts` | Create | Challenge store, verify, JWT issue/check. |
| `packages/relay/src/app.ts` | Create | Fastify app factory: auth/enroll/invite/registry routes. |
| `packages/relay/src/live.ts` | Create | socket.io layer: machine uplink + client registry events. |
| `packages/relay/src/server.ts` | Create | Entry point: env config, store selection, listen. |
| `packages/relay/src/*.test.ts` | Create | Unit tests (in-memory store, `app.inject`). |
| `packages/relay/src/relay.live.test.ts` | Create | `CADRE_LIVE_RELAY=1` integration test. |
| `packages/daemon/src/uplink.ts` (+ test) | Create | `RelayUplink`: auth, snapshot, lifecycle deltas. |
| `packages/cli/src/pair.ts` (+ test) | Create | Keygen + enroll + persist `~/.cadre/relay.json`. |
| `packages/cli/src/cli.ts`, `bin.ts`, `host.ts` | Modify | `pair` command; uplink start when config present. |
| `deploy/docker-compose.yml`, `deploy/coturn/turnserver.conf`, `deploy/.env.example` | Create | 4-service self-host stack. |

Naming pinned now (used consistently below): `RelayStore`, `InMemoryRelayStore`, `PrismaRelayStore`, `RelayAuth`, `buildApp(deps)`, `attachLive(io, deps)`, `RelayUplink`, config file `~/.cadre/relay.json` shape `{ relayUrl, machineId, publicKey, secretKey }` (base64 keys).

---

## Task 1: Protocol schemas for the relay surface

**Files:**
- Create: `packages/protocol/src/relay.ts`
- Create: `packages/protocol/src/relay.test.ts`
- Modify: `packages/protocol/src/index.ts`

- [ ] **Step 1: Write failing tests**

`packages/protocol/src/relay.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import {
  AuthChallengeRequest, AuthChallengeResponse, AuthVerifyRequest, AuthVerifyResponse,
  EnrollUserRequest, EnrollMachineRequest, InviteCreateRequest, InviteCreateResponse,
  MachineInfo, RegistrySession, RegistryEvent, UplinkHello, UplinkSessionUpsert, UplinkSessionRemoved,
} from "./relay.js";

describe("relay schemas", () => {
  it("accepts the auth round-trip shapes", () => {
    const ch = { publicKey: "pk-base64" };
    expect(AuthChallengeRequest.parse(ch)).toEqual(ch);
    const chr = { challengeId: "c-1", nonce: "n-base64" };
    expect(AuthChallengeResponse.parse(chr)).toEqual(chr);
    const v = { challengeId: "c-1", signature: "sig-base64" };
    expect(AuthVerifyRequest.parse(v)).toEqual(v);
    const vr = { token: "jwt", principal: { kind: "user", id: "u-1" } };
    expect(AuthVerifyResponse.parse(vr)).toEqual(vr);
  });

  it("accepts enrollment shapes and rejects bad invite kinds", () => {
    const eu = { code: "AB12CD", publicKey: "pk", displayName: "Yihao" };
    expect(EnrollUserRequest.parse(eu)).toEqual(eu);
    const em = { code: "AB12CD", publicKey: "pk", name: "dev-box" };
    expect(EnrollMachineRequest.parse(em)).toEqual(em);
    expect(InviteCreateRequest.safeParse({ kind: "alien" }).success).toBe(false);
    const ir = { code: "AB12CD", kind: "machine", expiresAt: 1718000000000 };
    expect(InviteCreateResponse.parse(ir)).toEqual(ir);
  });

  it("accepts registry shapes and events", () => {
    const m = { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: 1718000000000 };
    expect(MachineInfo.parse(m)).toEqual(m);
    const s = {
      sessionId: "s-1", machineId: "m-1", class: "app-managed",
      status: "running", encryptedMeta: "blob", updatedAt: 1718000000000,
    };
    expect(RegistrySession.parse(s)).toEqual(s);
    const ev = { type: "registry.session.upsert", session: s };
    expect(RegistryEvent.parse(ev)).toEqual(ev);
    expect(RegistryEvent.safeParse({ type: "registry.unknown" }).success).toBe(false);
  });

  it("accepts uplink messages", () => {
    const hello = {
      type: "uplink.hello",
      sessions: [{
        sessionId: "s-1", machineId: "m-1", class: "human-started",
        status: "running", encryptedMeta: "blob", updatedAt: 1718000000000,
      }],
    };
    expect(UplinkHello.parse(hello)).toEqual(hello);
    const up = { type: "uplink.session.upsert", session: hello.sessions[0] };
    expect(UplinkSessionUpsert.parse(up)).toEqual(up);
    const rm = { type: "uplink.session.removed", sessionId: "s-1" };
    expect(UplinkSessionRemoved.parse(rm)).toEqual(rm);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — `Cannot find module './relay.js'`.

- [ ] **Step 3: Implement the schemas**

`packages/protocol/src/relay.ts`:

```typescript
import { z } from "zod";
import { MachineId, SessionId, Timestamp } from "./primitives.js";

// ---- auth (REST) ----
export const PrincipalKind = z.enum(["user", "machine"]);
export type PrincipalKind = z.infer<typeof PrincipalKind>;

export const AuthChallengeRequest = z.object({ publicKey: z.string().min(1) });
export type AuthChallengeRequest = z.infer<typeof AuthChallengeRequest>;

export const AuthChallengeResponse = z.object({ challengeId: z.string(), nonce: z.string() });
export type AuthChallengeResponse = z.infer<typeof AuthChallengeResponse>;

export const AuthVerifyRequest = z.object({ challengeId: z.string(), signature: z.string() });
export type AuthVerifyRequest = z.infer<typeof AuthVerifyRequest>;

export const AuthVerifyResponse = z.object({
  token: z.string(),
  principal: z.object({ kind: PrincipalKind, id: z.string() }),
});
export type AuthVerifyResponse = z.infer<typeof AuthVerifyResponse>;

// ---- enrollment (REST) ----
export const InviteKind = z.enum(["user", "machine"]);
export type InviteKind = z.infer<typeof InviteKind>;

export const InviteCreateRequest = z.object({ kind: InviteKind });
export type InviteCreateRequest = z.infer<typeof InviteCreateRequest>;

export const InviteCreateResponse = z.object({
  code: z.string(),
  kind: InviteKind,
  expiresAt: Timestamp,
});
export type InviteCreateResponse = z.infer<typeof InviteCreateResponse>;

export const EnrollUserRequest = z.object({
  code: z.string(),
  publicKey: z.string().min(1),
  displayName: z.string().min(1),
});
export type EnrollUserRequest = z.infer<typeof EnrollUserRequest>;

export const EnrollMachineRequest = z.object({
  code: z.string(),
  publicKey: z.string().min(1),
  name: z.string().min(1),
});
export type EnrollMachineRequest = z.infer<typeof EnrollMachineRequest>;

// ---- registry (REST reads + socket events) ----
export const MachineInfo = z.object({
  machineId: MachineId,
  name: z.string(),
  online: z.boolean(),
  lastSeenAt: Timestamp,
});
export type MachineInfo = z.infer<typeof MachineInfo>;

export const RegistrySessionStatus = z.enum(["running", "ended", "error"]);
export type RegistrySessionStatus = z.infer<typeof RegistrySessionStatus>;

export const RegistrySession = z.object({
  sessionId: SessionId,
  machineId: MachineId,
  class: z.enum(["app-managed", "human-started"]),
  status: RegistrySessionStatus,
  encryptedMeta: z.string(), // opaque blob; relay never decrypts
  updatedAt: Timestamp,
});
export type RegistrySession = z.infer<typeof RegistrySession>;

export const RegistryMachineOnline = z.object({ type: z.literal("registry.machine.online"), machine: MachineInfo });
export const RegistryMachineOffline = z.object({ type: z.literal("registry.machine.offline"), machineId: MachineId });
export const RegistrySessionUpsert = z.object({ type: z.literal("registry.session.upsert"), session: RegistrySession });
export const RegistrySessionRemoved = z.object({ type: z.literal("registry.session.removed"), sessionId: SessionId });

export const RegistryEvent = z.discriminatedUnion("type", [
  RegistryMachineOnline, RegistryMachineOffline, RegistrySessionUpsert, RegistrySessionRemoved,
]);
export type RegistryEvent = z.infer<typeof RegistryEvent>;

// ---- daemon uplink (socket, machine -> relay) ----
export const UplinkHello = z.object({
  type: z.literal("uplink.hello"),
  sessions: z.array(RegistrySession),
});
export type UplinkHello = z.infer<typeof UplinkHello>;

export const UplinkSessionUpsert = z.object({ type: z.literal("uplink.session.upsert"), session: RegistrySession });
export type UplinkSessionUpsert = z.infer<typeof UplinkSessionUpsert>;

export const UplinkSessionRemoved = z.object({ type: z.literal("uplink.session.removed"), sessionId: SessionId });
export type UplinkSessionRemoved = z.infer<typeof UplinkSessionRemoved>;

export const UplinkMessage = z.discriminatedUnion("type", [UplinkHello, UplinkSessionUpsert, UplinkSessionRemoved]);
export type UplinkMessage = z.infer<typeof UplinkMessage>;
```

Append to `packages/protocol/src/index.ts`:

```typescript
export * from "./relay.js";
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS (all existing + new tests).

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/relay.ts packages/protocol/src/relay.test.ts packages/protocol/src/index.ts
git commit -m "feat(protocol): relay auth/enroll/registry/uplink schemas"
```

---

## Task 2: Relay package scaffold + crypto + store

**Files:**
- Modify: `packages/relay/package.json`
- Create: `packages/relay/tsconfig.json`, `packages/relay/vitest.config.ts`
- Create: `packages/relay/prisma/schema.prisma`
- Create: `packages/relay/src/crypto.ts`, `packages/relay/src/crypto.test.ts`
- Create: `packages/relay/src/store.ts`, `packages/relay/src/store.test.ts`

- [ ] **Step 1: Package manifest + config**

`packages/relay/package.json` (replace stub):

```json
{
  "name": "cadre-relay",
  "version": "0.0.0",
  "private": true,
  "description": "Signaling / discovery relay: auth, machine & session registry, presence, handshake brokering, TURN coordination. Stores only ciphertext + routing metadata. See DESIGN.md §4.3.",
  "license": "MIT",
  "type": "module",
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test": "vitest run --exclude '**/*.live.test.ts'",
    "test:live": "vitest run src/relay.live.test.ts",
    "start": "node dist/server.js",
    "prisma:generate": "prisma generate",
    "prisma:migrate": "prisma migrate deploy"
  },
  "dependencies": {
    "@cadre/protocol": "workspace:*",
    "@fastify/rate-limit": "^10.1.0",
    "@prisma/client": "^6.4.0",
    "fastify": "^5.2.0",
    "jose": "^5.9.0",
    "socket.io": "^4.8.0",
    "tweetnacl": "^1.0.3",
    "zod": "^3.23.8"
  },
  "devDependencies": {
    "prisma": "^6.4.0",
    "socket.io-client": "^4.8.0",
    "typescript": "^5.6.0",
    "vitest": "^2.1.0"
  }
}
```

`packages/relay/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "outDir": "dist", "rootDir": "src" },
  "include": ["src"]
}
```

`packages/relay/vitest.config.ts`:

```typescript
import { defineConfig } from "vitest/config";
export default defineConfig({ test: { environment: "node" } });
```

Run: `pnpm install` (workspace root). Expected: resolves cleanly.

- [ ] **Step 2: Prisma schema**

`packages/relay/prisma/schema.prisma`:

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model User {
  id          String    @id @default(cuid())
  publicKey   String    @unique
  displayName String
  isAdmin     Boolean   @default(false)
  createdAt   DateTime  @default(now())
  machines    Machine[]
  invites     Invite[]
}

model Machine {
  id          String    @id @default(cuid())
  publicKey   String    @unique
  name        String
  ownerUserId String
  owner       User      @relation(fields: [ownerUserId], references: [id])
  createdAt   DateTime  @default(now())
  lastSeenAt  DateTime  @default(now())
  sessions    Session[]
}

model Invite {
  code              String   @id
  kind              String   // "user" | "machine"
  createdByUserId   String
  createdBy         User     @relation(fields: [createdByUserId], references: [id])
  expiresAt         DateTime
  usedByPrincipalId String?
}

model Session {
  id            String   @id // vendor-agnostic session id
  machineId     String
  machine       Machine  @relation(fields: [machineId], references: [id])
  class         String   // "app-managed" | "human-started"
  status        String   // "running" | "ended" | "error"
  encryptedMeta String   // opaque blob
  updatedAt     DateTime
}
```

- [ ] **Step 3: Failing crypto tests**

`packages/relay/src/crypto.test.ts`:

```typescript
import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import { b64, b64decode, generateInviteCode, verifySignature } from "./crypto.js";

describe("crypto helpers", () => {
  it("verifies a detached ed25519 signature (and rejects a forged one)", () => {
    const kp = nacl.sign.keyPair();
    const nonce = nacl.randomBytes(32);
    const sig = nacl.sign.detached(nonce, kp.secretKey);
    expect(verifySignature(b64(nonce), b64(sig), b64(kp.publicKey))).toBe(true);
    const other = nacl.sign.keyPair();
    expect(verifySignature(b64(nonce), b64(sig), b64(other.publicKey))).toBe(false);
  });

  it("round-trips base64", () => {
    const bytes = nacl.randomBytes(16);
    expect(b64decode(b64(bytes))).toEqual(bytes);
  });

  it("generates distinct, url-safe invite codes", () => {
    const a = generateInviteCode();
    const b = generateInviteCode();
    expect(a).not.toEqual(b);
    expect(a).toMatch(/^[A-Z2-7]{10}$/);
  });
});
```

Run: `pnpm --filter cadre-relay test` → FAIL (`Cannot find module './crypto.js'`).

- [ ] **Step 4: Implement crypto helpers**

`packages/relay/src/crypto.ts`:

```typescript
import { randomBytes } from "node:crypto";
import nacl from "tweetnacl";

export const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
export const b64decode = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"));

export function verifySignature(nonceB64: string, signatureB64: string, publicKeyB64: string): boolean {
  try {
    return nacl.sign.detached.verify(b64decode(nonceB64), b64decode(signatureB64), b64decode(publicKeyB64));
  } catch {
    return false;
  }
}

// 10 chars from a 32-symbol alphabet (~50 bits): short enough to type, QR-able.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function generateInviteCode(): string {
  const bytes = randomBytes(10);
  let code = "";
  for (const byte of bytes) code += ALPHABET[byte % 32];
  return code;
}
```

Run: `pnpm --filter cadre-relay test` → crypto tests PASS.

- [ ] **Step 5: Failing store tests**

`packages/relay/src/store.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import { InMemoryRelayStore } from "./store.js";

describe("InMemoryRelayStore", () => {
  it("bootstraps the first admin exactly once", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    expect(admin.isAdmin).toBe(true);
    expect(await store.bootstrapAdmin("pk-other", "Other")).toBeNull(); // users table not empty
    expect(await store.findUserByPublicKey("pk-other")).toBeNull();
  });

  it("creates, consumes, and expires invites", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const invite = await store.createInvite("user", admin!.id, Date.now() + 60_000);
    expect(await store.consumeInvite(invite.code, "user", Date.now())).toBeTruthy();
    expect(await store.consumeInvite(invite.code, "user", Date.now())).toBeNull(); // single-use
    const stale = await store.createInvite("machine", admin!.id, Date.now() - 1);
    expect(await store.consumeInvite(stale.code, "machine", Date.now())).toBeNull(); // expired
  });

  it("upserts sessions idempotently and scopes them to machines", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const machine = await store.createMachine("pk-m", "dev-box", admin!.id);
    const session = {
      sessionId: "s-1", machineId: machine.id, class: "app-managed" as const,
      status: "running" as const, encryptedMeta: "blob", updatedAt: Date.now(),
    };
    await store.upsertSession(session);
    await store.upsertSession({ ...session, status: "ended" });
    const sessions = await store.listSessions(machine.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.status).toBe("ended");
    await store.removeSession("s-1");
    expect(await store.listSessions(machine.id)).toHaveLength(0);
  });
});
```

Run: `pnpm --filter cadre-relay test` → FAIL (`Cannot find module './store.js'`).

- [ ] **Step 6: Implement the store interface + in-memory impl**

`packages/relay/src/store.ts`:

```typescript
import type { RegistrySession } from "@cadre/protocol";
import { randomUUID } from "node:crypto";
import { generateInviteCode } from "./crypto.js";

export interface UserRow {
  id: string; publicKey: string; displayName: string; isAdmin: boolean;
}
export interface MachineRow {
  id: string; publicKey: string; name: string; ownerUserId: string; lastSeenAt: number;
}
export interface InviteRow {
  code: string; kind: "user" | "machine"; createdByUserId: string; expiresAt: number; usedByPrincipalId?: string;
}

export interface RelayStore {
  bootstrapAdmin(publicKey: string, displayName: string): Promise<UserRow | null>;
  findUserByPublicKey(publicKey: string): Promise<UserRow | null>;
  findMachineByPublicKey(publicKey: string): Promise<MachineRow | null>;
  createUser(publicKey: string, displayName: string): Promise<UserRow>;
  createMachine(publicKey: string, name: string, ownerUserId: string): Promise<MachineRow>;
  createInvite(kind: "user" | "machine", createdByUserId: string, expiresAt: number): Promise<InviteRow>;
  /** Atomically consume: returns the invite if valid (right kind, unexpired, unused), else null. */
  consumeInvite(code: string, kind: "user" | "machine", now: number): Promise<InviteRow | null>;
  touchMachine(machineId: string, lastSeenAt: number): Promise<void>;
  listMachines(): Promise<MachineRow[]>;
  upsertSession(session: RegistrySession): Promise<void>;
  removeSession(sessionId: string): Promise<void>;
  listSessions(machineId: string): Promise<RegistrySession[]>;
}

export class InMemoryRelayStore implements RelayStore {
  private users = new Map<string, UserRow>();
  private machines = new Map<string, MachineRow>();
  private invites = new Map<string, InviteRow>();
  private sessions = new Map<string, RegistrySession>();

  async bootstrapAdmin(publicKey: string, displayName: string): Promise<UserRow | null> {
    if (this.users.size > 0) return null;
    const row: UserRow = { id: randomUUID(), publicKey, displayName, isAdmin: true };
    this.users.set(row.id, row);
    return row;
  }
  async findUserByPublicKey(publicKey: string) {
    return [...this.users.values()].find((u) => u.publicKey === publicKey) ?? null;
  }
  async findMachineByPublicKey(publicKey: string) {
    return [...this.machines.values()].find((m) => m.publicKey === publicKey) ?? null;
  }
  async createUser(publicKey: string, displayName: string): Promise<UserRow> {
    const row: UserRow = { id: randomUUID(), publicKey, displayName, isAdmin: false };
    this.users.set(row.id, row);
    return row;
  }
  async createMachine(publicKey: string, name: string, ownerUserId: string): Promise<MachineRow> {
    const row: MachineRow = { id: randomUUID(), publicKey, name, ownerUserId, lastSeenAt: Date.now() };
    this.machines.set(row.id, row);
    return row;
  }
  async createInvite(kind: "user" | "machine", createdByUserId: string, expiresAt: number): Promise<InviteRow> {
    const row: InviteRow = { code: generateInviteCode(), kind, createdByUserId, expiresAt };
    this.invites.set(row.code, row);
    return row;
  }
  async consumeInvite(code: string, kind: "user" | "machine", now: number): Promise<InviteRow | null> {
    const invite = this.invites.get(code);
    if (!invite || invite.kind !== kind || invite.usedByPrincipalId || invite.expiresAt <= now) return null;
    invite.usedByPrincipalId = "consumed"; // single-use: claimed at consume time
    return invite;
  }
  async touchMachine(machineId: string, lastSeenAt: number): Promise<void> {
    const machine = this.machines.get(machineId);
    if (machine) machine.lastSeenAt = lastSeenAt;
  }
  async listMachines(): Promise<MachineRow[]> {
    return [...this.machines.values()];
  }
  async upsertSession(session: RegistrySession): Promise<void> {
    this.sessions.set(session.sessionId, session);
  }
  async removeSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }
  async listSessions(machineId: string): Promise<RegistrySession[]> {
    return [...this.sessions.values()].filter((s) => s.machineId === machineId);
  }
}
```

Run: `pnpm --filter cadre-relay test` → PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/relay
git commit -m "feat(relay): package scaffold, crypto helpers, RelayStore + in-memory impl"
```

---

## Task 3: Auth module (challenges + JWT)

**Files:**
- Create: `packages/relay/src/auth.ts`
- Create: `packages/relay/src/auth.test.ts`

- [ ] **Step 1: Write failing tests**

`packages/relay/src/auth.test.ts`:

```typescript
import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import { RelayAuth } from "./auth.js";
import { b64, b64decode } from "./crypto.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("RelayAuth", () => {
  it("issues a challenge and verifies a correct signature (single-use)", () => {
    const auth = new RelayAuth(SECRET);
    const kp = nacl.sign.keyPair();
    const { challengeId, nonce } = auth.createChallenge(b64(kp.publicKey));
    const sig = b64(nacl.sign.detached(b64decode(nonce), kp.secretKey));
    expect(auth.verifyChallenge(challengeId, sig)).toBe(b64(kp.publicKey));
    expect(auth.verifyChallenge(challengeId, sig)).toBeNull(); // replay
  });

  it("rejects bad signatures and expired challenges", () => {
    const auth = new RelayAuth(SECRET, 3600, 1_000);
    const kp = nacl.sign.keyPair();
    const intruder = nacl.sign.keyPair();
    const a = auth.createChallenge(b64(kp.publicKey), 1_000_000);
    const badSig = b64(nacl.sign.detached(b64decode(a.nonce), intruder.secretKey));
    expect(auth.verifyChallenge(a.challengeId, badSig, 1_000_500)).toBeNull();
    const b = auth.createChallenge(b64(kp.publicKey), 1_000_000);
    const goodSig = b64(nacl.sign.detached(b64decode(b.nonce), kp.secretKey));
    expect(auth.verifyChallenge(b.challengeId, goodSig, 1_002_000)).toBeNull(); // past TTL
  });

  it("round-trips a JWT and rejects tampering", async () => {
    const auth = new RelayAuth(SECRET);
    const token = await auth.issueToken({ kind: "machine", id: "m-1" });
    expect(await auth.checkToken(token)).toEqual({ kind: "machine", id: "m-1" });
    expect(await auth.checkToken(token.slice(0, -2) + "xx")).toBeNull();
    expect(await auth.checkToken("not-a-jwt")).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL — `Cannot find module './auth.js'`.

- [ ] **Step 3: Implement**

`packages/relay/src/auth.ts`:

```typescript
import { SignJWT, jwtVerify } from "jose";
import { randomBytes, randomUUID } from "node:crypto";
import { b64, verifySignature } from "./crypto.js";

export interface Principal {
  kind: "user" | "machine";
  id: string;
}

interface PendingChallenge {
  publicKey: string;
  nonce: string;
  expiresAt: number;
}

export class RelayAuth {
  private readonly challenges = new Map<string, PendingChallenge>();

  constructor(
    private readonly secret: Uint8Array,
    private readonly tokenTtlSeconds = 3600,
    private readonly challengeTtlMs = 60_000,
  ) {}

  createChallenge(publicKey: string, now = Date.now()): { challengeId: string; nonce: string } {
    const challengeId = randomUUID();
    const nonce = b64(randomBytes(32));
    this.challenges.set(challengeId, { publicKey, nonce, expiresAt: now + this.challengeTtlMs });
    return { challengeId, nonce };
  }

  /** Returns the challenge's publicKey when the signature is valid; consumes the challenge either way. */
  verifyChallenge(challengeId: string, signature: string, now = Date.now()): string | null {
    const challenge = this.challenges.get(challengeId);
    this.challenges.delete(challengeId);
    if (!challenge || challenge.expiresAt <= now) return null;
    return verifySignature(challenge.nonce, signature, challenge.publicKey) ? challenge.publicKey : null;
  }

  async issueToken(principal: Principal): Promise<string> {
    return await new SignJWT({ kind: principal.kind })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(principal.id)
      .setIssuedAt()
      .setExpirationTime(`${this.tokenTtlSeconds}s`)
      .sign(this.secret);
  }

  async checkToken(token: string): Promise<Principal | null> {
    try {
      const { payload } = await jwtVerify(token, this.secret);
      if (typeof payload.sub !== "string") return null;
      if (payload.kind !== "user" && payload.kind !== "machine") return null;
      return { kind: payload.kind, id: payload.sub };
    } catch {
      return null;
    }
  }
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test` → PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/auth.ts packages/relay/src/auth.test.ts
git commit -m "feat(relay): challenge/response auth + short-lived JWTs"
```

---

## Task 4: Fastify app — auth, enrollment, invites, registry reads

**Files:**
- Create: `packages/relay/src/app.ts`
- Create: `packages/relay/src/app.test.ts`

- [ ] **Step 1: Write failing tests**

`packages/relay/src/app.test.ts` (drives every route through `app.inject` with real crypto):

```typescript
import nacl from "tweetnacl";
import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { RelayAuth } from "./auth.js";
import { b64, b64decode } from "./crypto.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

async function authenticate(app: FastifyInstance, kp: nacl.SignKeyPair): Promise<string> {
  const ch = await app.inject({ method: "POST", url: "/auth/challenge", payload: { publicKey: b64(kp.publicKey) } });
  const { challengeId, nonce } = ch.json();
  const signature = b64(nacl.sign.detached(b64decode(nonce), kp.secretKey));
  const v = await app.inject({ method: "POST", url: "/auth/verify", payload: { challengeId, signature } });
  expect(v.statusCode).toBe(200);
  return v.json().token as string;
}

describe("relay app", () => {
  let app: FastifyInstance;
  let store: InMemoryRelayStore;
  let online: Set<string>;
  const adminKp = nacl.sign.keyPair();

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    online = new Set();
    app = await buildApp({
      store,
      auth: new RelayAuth(SECRET),
      online,
      bootstrapAdminPublicKey: b64(adminKp.publicKey),
      inviteTtlMs: 900_000,
    });
  });

  it("bootstraps the admin and authenticates them", async () => {
    const token = await authenticate(app, adminKp);
    expect(token.length).toBeGreaterThan(20);
  });

  it("rejects auth for unknown keys with a uniform 401", async () => {
    const stranger = nacl.sign.keyPair();
    const ch = await app.inject({ method: "POST", url: "/auth/challenge", payload: { publicKey: b64(stranger.publicKey) } });
    const { challengeId, nonce } = ch.json();
    const signature = b64(nacl.sign.detached(b64decode(nonce), stranger.secretKey));
    const v = await app.inject({ method: "POST", url: "/auth/verify", payload: { challengeId, signature } });
    expect(v.statusCode).toBe(401);
    expect(v.json()).toEqual({ error: "unauthorized" });
  });

  it("enrolls a user via an admin invite (single-use)", async () => {
    const adminToken = await authenticate(app, adminKp);
    const inv = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "user" },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(inv.statusCode).toBe(200);
    const { code } = inv.json();
    const newcomer = nacl.sign.keyPair();
    const enroll = await app.inject({
      method: "POST", url: "/enroll/user",
      payload: { code, publicKey: b64(newcomer.publicKey), displayName: "New Person" },
    });
    expect(enroll.statusCode).toBe(200);
    await authenticate(app, newcomer); // can now log in
    const again = await app.inject({
      method: "POST", url: "/enroll/user",
      payload: { code, publicKey: b64(nacl.sign.keyPair().publicKey), displayName: "Too Late" },
    });
    expect(again.statusCode).toBe(400);
  });

  it("requires admin for user invites but not machine invites", async () => {
    const adminToken = await authenticate(app, adminKp);
    const inv = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "user" },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const memberKp = nacl.sign.keyPair();
    await app.inject({
      method: "POST", url: "/enroll/user",
      payload: { code: inv.json().code, publicKey: b64(memberKp.publicKey), displayName: "Member" },
    });
    const memberToken = await authenticate(app, memberKp);
    const userInvite = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "user" },
      headers: { authorization: `Bearer ${memberToken}` },
    });
    expect(userInvite.statusCode).toBe(403);
    const machineInvite = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "machine" },
      headers: { authorization: `Bearer ${memberToken}` },
    });
    expect(machineInvite.statusCode).toBe(200);
  });

  it("pairs a machine and lists it in the registry with online flag", async () => {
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
    expect(enroll.statusCode).toBe(200);
    const machineId = enroll.json().machineId as string;
    online.add(machineId);
    const list = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${adminToken}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      { machineId, name: "dev-box", online: true, lastSeenAt: expect.any(Number) },
    ]);
    const sessions = await app.inject({
      method: "GET", url: `/machines/${machineId}/sessions`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(sessions.statusCode).toBe(200);
    expect(sessions.json()).toEqual([]);
  });

  it("rejects registry reads without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/machines" });
    expect(res.statusCode).toBe(401);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL — `Cannot find module './app.js'`.

- [ ] **Step 3: Implement the app factory**

`packages/relay/src/app.ts`:

```typescript
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  AuthChallengeRequest, AuthVerifyRequest, EnrollMachineRequest, EnrollUserRequest, InviteCreateRequest,
} from "@cadre/protocol";
import type { Principal, RelayAuth } from "./auth.js";
import type { RelayStore } from "./store.js";

export interface AppDeps {
  store: RelayStore;
  auth: RelayAuth;
  /** machineIds currently connected via the live layer (Task 5 maintains it). */
  online: Set<string>;
  bootstrapAdminPublicKey?: string;
  inviteTtlMs: number;
}

const unauthorized = (reply: FastifyReply) => reply.code(401).send({ error: "unauthorized" });

async function principalFrom(req: FastifyRequest, deps: AppDeps): Promise<Principal | null> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  return await deps.auth.checkToken(header.slice("Bearer ".length));
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  // Default-config rate limiting on the unauthenticated surface (spec §7: tuning beyond
  // defaults is out of scope). Generous enough not to disturb the test suites.
  await app.register(import("@fastify/rate-limit"), { max: 100, timeWindow: "1 minute" });

  if (deps.bootstrapAdminPublicKey) {
    await deps.store.bootstrapAdmin(deps.bootstrapAdminPublicKey, "admin");
  }

  app.post("/auth/challenge", async (req, reply) => {
    const parsed = AuthChallengeRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "bad request" });
    // Challenges are issued even for unknown keys (no user enumeration); verify fails later.
    return deps.auth.createChallenge(parsed.data.publicKey);
  });

  app.post("/auth/verify", async (req, reply) => {
    const parsed = AuthVerifyRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "bad request" });
    const publicKey = deps.auth.verifyChallenge(parsed.data.challengeId, parsed.data.signature);
    if (!publicKey) return unauthorized(reply);
    const user = await deps.store.findUserByPublicKey(publicKey);
    const machine = user ? null : await deps.store.findMachineByPublicKey(publicKey);
    const principal: Principal | null = user
      ? { kind: "user", id: user.id }
      : machine
        ? { kind: "machine", id: machine.id }
        : null;
    if (!principal) return unauthorized(reply); // enrolled principals only — uniform 401
    return { token: await deps.auth.issueToken(principal), principal };
  });

  app.post("/invites", async (req, reply) => {
    const principal = await principalFrom(req, deps);
    if (!principal || principal.kind !== "user") return unauthorized(reply);
    const parsed = InviteCreateRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "bad request" });
    // Admin gate for user invites; any authenticated human may create machine invites.
    if (parsed.data.kind === "user" && !(await deps.store.isAdmin(principal.id))) {
      return reply.code(403).send({ error: "forbidden" });
    }
    const invite = await deps.store.createInvite(parsed.data.kind, principal.id, Date.now() + deps.inviteTtlMs);
    return { code: invite.code, kind: invite.kind, expiresAt: invite.expiresAt };
  });

  app.post("/enroll/user", async (req, reply) => {
    const parsed = EnrollUserRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "bad request" });
    const invite = await deps.store.consumeInvite(parsed.data.code, "user", Date.now());
    if (!invite) return reply.code(400).send({ error: "invalid invite" });
    if (await deps.store.findUserByPublicKey(parsed.data.publicKey)) return reply.code(409).send({ error: "key already enrolled" });
    const user = await deps.store.createUser(parsed.data.publicKey, parsed.data.displayName);
    return { userId: user.id };
  });

  app.post("/enroll/machine", async (req, reply) => {
    const parsed = EnrollMachineRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "bad request" });
    const invite = await deps.store.consumeInvite(parsed.data.code, "machine", Date.now());
    if (!invite) return reply.code(400).send({ error: "invalid invite" });
    if (await deps.store.findMachineByPublicKey(parsed.data.publicKey)) return reply.code(409).send({ error: "key already enrolled" });
    const machine = await deps.store.createMachine(parsed.data.publicKey, parsed.data.name, invite.createdByUserId);
    return { machineId: machine.id, ownerUserId: machine.ownerUserId };
  });

  app.get("/machines", async (req, reply) => {
    const principal = await principalFrom(req, deps);
    if (!principal) return unauthorized(reply);
    const machines = await deps.store.listMachines();
    return machines.map((m) => ({
      machineId: m.id, name: m.name, online: deps.online.has(m.id), lastSeenAt: m.lastSeenAt,
    }));
  });

  app.get("/machines/:id/sessions", async (req, reply) => {
    const principal = await principalFrom(req, deps);
    if (!principal) return unauthorized(reply);
    const { id } = req.params as { id: string };
    return await deps.store.listSessions(id);
  });

  return app;
}
```

**Interface addition surfaced here:** the admin gate needs `RelayStore.isAdmin(userId)`. Add to `packages/relay/src/store.ts`:

```typescript
// in RelayStore interface:
  isAdmin(userId: string): Promise<boolean>;

// in InMemoryRelayStore:
  async isAdmin(userId: string): Promise<boolean> {
    return this.users.get(userId)?.isAdmin ?? false;
  }
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test`
Expected: PASS — all app tests green.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/app.ts packages/relay/src/app.test.ts packages/relay/src/store.ts
git commit -m "feat(relay): REST surface — auth, invites, enrollment, registry reads"
```

---

## Task 5: Live layer — machine uplink + client registry events (socket.io)

**Files:**
- Create: `packages/relay/src/live.ts`
- Create: `packages/relay/src/live.test.ts`

- [ ] **Step 1: Write failing tests**

`packages/relay/src/live.test.ts` (real socket.io server on an ephemeral port, real client):

```typescript
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("relay live layer", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let online: Set<string>;
  let port: number;
  let machineId: string;
  const sockets: Socket[] = [];

  const connect = (token: string): Socket => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token }, transports: ["websocket"] });
    sockets.push(sock);
    return sock;
  };
  const once = <T>(sock: Socket, event: string): Promise<T> =>
    new Promise((resolve) => sock.once(event, resolve));

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    online = new Set();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    machineId = (await store.createMachine("pk-m", "dev-box", admin!.id)).id;
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const sock of sockets) sock.disconnect();
    sockets.length = 0;
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("rejects connections without a valid token", async () => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token: "garbage" }, transports: ["websocket"] });
    sockets.push(sock);
    const err = await new Promise<Error>((resolve) => sock.once("connect_error", resolve));
    expect(err.message).toBe("unauthorized");
  });

  it("marks a machine online, ingests its hello snapshot, and notifies clients", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const onlineEvent = once<{ type: string; machine: { machineId: string } }>(client, "registry");
    const machine = connect(machineToken);
    await once(machine, "connect");
    expect((await onlineEvent).type).toBe("registry.machine.online");
    const upsertEvent = once<{ type: string; session: { sessionId: string } }>(client, "registry");
    machine.emit("uplink", {
      type: "uplink.hello",
      sessions: [{
        sessionId: "s-1", machineId, class: "app-managed", status: "running",
        encryptedMeta: "blob", updatedAt: Date.now(),
      }],
    });
    const upsert = await upsertEvent;
    expect(upsert.type).toBe("registry.session.upsert");
    expect(upsert.session.sessionId).toBe("s-1");
    expect(online.has(machineId)).toBe(true);
    expect(await store.listSessions(machineId)).toHaveLength(1);
  });

  it("ignores cross-machine advertisements", async () => {
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const machine = connect(machineToken);
    await once(machine, "connect");
    machine.emit("uplink", {
      type: "uplink.session.upsert",
      session: {
        sessionId: "s-evil", machineId: "someone-else", class: "app-managed",
        status: "running", encryptedMeta: "x", updatedAt: Date.now(),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await store.listSessions("someone-else")).toHaveLength(0);
  });

  it("broadcasts machine.offline on disconnect", async () => {
    const userToken = await auth.issueToken({ kind: "user", id: "u-1" });
    const machineToken = await auth.issueToken({ kind: "machine", id: machineId });
    const client = connect(userToken);
    await once(client, "connect");
    const machine = connect(machineToken);
    await once(machine, "connect");
    await new Promise((resolve) => setTimeout(resolve, 50)); // let online event pass
    const offlineEvent = once<{ type: string; machineId: string }>(client, "registry");
    machine.disconnect();
    const offline = await offlineEvent;
    expect(offline).toEqual({ type: "registry.machine.offline", machineId });
    expect(online.has(machineId)).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL — `Cannot find module './live.js'`.

- [ ] **Step 3: Implement**

`packages/relay/src/live.ts`:

```typescript
import type { Server, Socket } from "socket.io";
import { RegistryEvent, UplinkMessage, type RegistrySession } from "@cadre/protocol";
import type { Principal, RelayAuth } from "./auth.js";
import type { RelayStore } from "./store.js";

export interface LiveDeps {
  store: RelayStore;
  auth: RelayAuth;
  online: Set<string>;
}

const CLIENTS_ROOM = "clients";

function emitRegistry(io: Server, event: RegistryEvent): void {
  io.to(CLIENTS_ROOM).emit("registry", event);
}

export function attachLive(io: Server, deps: LiveDeps): void {
  io.use(async (socket, next) => {
    const token = (socket.handshake.auth as { token?: string }).token;
    const principal = token ? await deps.auth.checkToken(token) : null;
    if (!principal) return next(new Error("unauthorized"));
    (socket.data as { principal: Principal }).principal = principal;
    next();
  });

  io.on("connection", (socket: Socket) => {
    const { principal } = socket.data as { principal: Principal };

    if (principal.kind === "user") {
      void socket.join(CLIENTS_ROOM);
      return;
    }

    // machine connection
    const machineId = principal.id;
    deps.online.add(machineId);
    void deps.store.touchMachine(machineId, Date.now());
    void deps.store
      .listMachines()
      .then((machines) => {
        const machine = machines.find((m) => m.id === machineId);
        if (machine) {
          emitRegistry(io, {
            type: "registry.machine.online",
            machine: { machineId, name: machine.name, online: true, lastSeenAt: machine.lastSeenAt },
          });
        }
      });

    socket.on("uplink", async (raw: unknown) => {
      const parsed = UplinkMessage.safeParse(raw);
      if (!parsed.success) return;
      const msg = parsed.data;
      const ownSession = (s: RegistrySession) => s.machineId === machineId;
      if (msg.type === "uplink.hello") {
        for (const session of msg.sessions.filter(ownSession)) {
          await deps.store.upsertSession(session);
          emitRegistry(io, { type: "registry.session.upsert", session });
        }
      } else if (msg.type === "uplink.session.upsert") {
        if (!ownSession(msg.session)) return;
        await deps.store.upsertSession(msg.session);
        emitRegistry(io, { type: "registry.session.upsert", session: msg.session });
      } else {
        const sessions = await deps.store.listSessions(machineId);
        if (!sessions.some((s) => s.sessionId === msg.sessionId)) return;
        await deps.store.removeSession(msg.sessionId);
        emitRegistry(io, { type: "registry.session.removed", sessionId: msg.sessionId });
      }
    });

    socket.on("disconnect", () => {
      deps.online.delete(machineId);
      void deps.store.touchMachine(machineId, Date.now());
      emitRegistry(io, { type: "registry.machine.offline", machineId });
    });
  });
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/live.ts packages/relay/src/live.test.ts
git commit -m "feat(relay): socket.io live layer — machine uplink + registry events"
```

---

## Task 6: Prisma store + server entry point

**Files:**
- Create: `packages/relay/src/store-prisma.ts`
- Create: `packages/relay/src/server.ts`

No new unit tests here: `PrismaRelayStore` is a thin mapping verified by the Task 10 live
integration test (vitest against fakes would only test the mock). TDD prototype exemption
does NOT apply elsewhere — this is the one deliberately integration-tested file.

- [ ] **Step 1: Implement the Prisma store**

`packages/relay/src/store-prisma.ts`:

```typescript
import { PrismaClient } from "@prisma/client";
import type { RegistrySession } from "@cadre/protocol";
import type { InviteRow, MachineRow, RelayStore, UserRow } from "./store.js";
import { generateInviteCode } from "./crypto.js";

const toUser = (u: { id: string; publicKey: string; displayName: string; isAdmin: boolean }): UserRow => ({
  id: u.id, publicKey: u.publicKey, displayName: u.displayName, isAdmin: u.isAdmin,
});
const toMachine = (m: { id: string; publicKey: string; name: string; ownerUserId: string; lastSeenAt: Date }): MachineRow => ({
  id: m.id, publicKey: m.publicKey, name: m.name, ownerUserId: m.ownerUserId, lastSeenAt: m.lastSeenAt.getTime(),
});
const toSession = (s: { id: string; machineId: string; class: string; status: string; encryptedMeta: string; updatedAt: Date }): RegistrySession => ({
  sessionId: s.id, machineId: s.machineId,
  class: s.class as RegistrySession["class"], status: s.status as RegistrySession["status"],
  encryptedMeta: s.encryptedMeta, updatedAt: s.updatedAt.getTime(),
});

export class PrismaRelayStore implements RelayStore {
  constructor(private readonly prisma: PrismaClient) {}

  async bootstrapAdmin(publicKey: string, displayName: string): Promise<UserRow | null> {
    return await this.prisma.$transaction(async (tx) => {
      if ((await tx.user.count()) > 0) return null;
      return toUser(await tx.user.create({ data: { publicKey, displayName, isAdmin: true } }));
    });
  }
  async findUserByPublicKey(publicKey: string): Promise<UserRow | null> {
    const u = await this.prisma.user.findUnique({ where: { publicKey } });
    return u ? toUser(u) : null;
  }
  async findMachineByPublicKey(publicKey: string): Promise<MachineRow | null> {
    const m = await this.prisma.machine.findUnique({ where: { publicKey } });
    return m ? toMachine(m) : null;
  }
  async isAdmin(userId: string): Promise<boolean> {
    const u = await this.prisma.user.findUnique({ where: { id: userId } });
    return u?.isAdmin ?? false;
  }
  async createUser(publicKey: string, displayName: string): Promise<UserRow> {
    return toUser(await this.prisma.user.create({ data: { publicKey, displayName } }));
  }
  async createMachine(publicKey: string, name: string, ownerUserId: string): Promise<MachineRow> {
    return toMachine(await this.prisma.machine.create({ data: { publicKey, name, ownerUserId } }));
  }
  async createInvite(kind: "user" | "machine", createdByUserId: string, expiresAt: number): Promise<InviteRow> {
    const created = await this.prisma.invite.create({
      data: { code: generateInviteCode(), kind, createdByUserId, expiresAt: new Date(expiresAt) },
    });
    return { code: created.code, kind, createdByUserId, expiresAt };
  }
  async consumeInvite(code: string, kind: "user" | "machine", now: number): Promise<InviteRow | null> {
    // Atomic single-use claim: conditional update wins exactly once.
    const claimed = await this.prisma.invite.updateMany({
      where: { code, kind, usedByPrincipalId: null, expiresAt: { gt: new Date(now) } },
      data: { usedByPrincipalId: "consumed" },
    });
    if (claimed.count === 0) return null;
    const invite = await this.prisma.invite.findUnique({ where: { code } });
    return invite
      ? { code: invite.code, kind, createdByUserId: invite.createdByUserId, expiresAt: invite.expiresAt.getTime(), usedByPrincipalId: "consumed" }
      : null;
  }
  async touchMachine(machineId: string, lastSeenAt: number): Promise<void> {
    await this.prisma.machine.update({ where: { id: machineId }, data: { lastSeenAt: new Date(lastSeenAt) } }).catch(() => {});
  }
  async listMachines(): Promise<MachineRow[]> {
    return (await this.prisma.machine.findMany()).map(toMachine);
  }
  async upsertSession(session: RegistrySession): Promise<void> {
    const data = {
      machineId: session.machineId, class: session.class, status: session.status,
      encryptedMeta: session.encryptedMeta, updatedAt: new Date(session.updatedAt),
    };
    await this.prisma.session.upsert({ where: { id: session.sessionId }, create: { id: session.sessionId, ...data }, update: data });
  }
  async removeSession(sessionId: string): Promise<void> {
    await this.prisma.session.delete({ where: { id: sessionId } }).catch(() => {});
  }
  async listSessions(machineId: string): Promise<RegistrySession[]> {
    return (await this.prisma.session.findMany({ where: { machineId } })).map(toSession);
  }
}
```

- [ ] **Step 2: Implement the server entry**

`packages/relay/src/server.ts`:

```typescript
import { PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import { buildApp } from "./app.js";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { PrismaRelayStore } from "./store-prisma.js";

const PORT = Number(process.env.PORT ?? 8787);
const JWT_SECRET = process.env.RELAY_JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error("[relay] RELAY_JWT_SECRET (>=32 chars) is required");
  process.exit(1);
}

const store = new PrismaRelayStore(new PrismaClient());
const auth = new RelayAuth(new TextEncoder().encode(JWT_SECRET));
const online = new Set<string>();

const app = await buildApp({
  store, auth, online,
  bootstrapAdminPublicKey: process.env.CADRE_BOOTSTRAP_ADMIN_PUBKEY,
  inviteTtlMs: 15 * 60 * 1000,
});

await app.ready();
const io = new Server(app.server, { transports: ["websocket", "polling"] });
attachLive(io, { store, auth, online });

await app.listen({ host: "0.0.0.0", port: PORT });
console.log(`[relay] listening on :${PORT}`);
```

- [ ] **Step 3: Typecheck**

Run: `pnpm --filter cadre-relay exec tsc -p tsconfig.json --noEmit` (after `pnpm --filter cadre-relay exec prisma generate` with any `DATABASE_URL` set, e.g. `postgresql://x:x@localhost:5432/x` — generate does not connect).
Expected: clean. (Runtime is exercised by Task 10.)

- [ ] **Step 4: Commit**

```bash
git add packages/relay/src/store-prisma.ts packages/relay/src/server.ts
git commit -m "feat(relay): Prisma store and server entry point"
```

---

## Task 7: Daemon relay uplink

**Files:**
- Create: `packages/daemon/src/uplink.ts`
- Create: `packages/daemon/src/uplink.test.ts`
- Modify: `packages/daemon/src/index.ts` (re-export `RelayUplink`; match the file's existing export style)
- Modify: `packages/daemon/package.json` (add `"socket.io-client": "^4.8.0"`, `"tweetnacl": "^1.0.3"`)

The uplink depends on injected accessors, NOT on SessionManager internals: `listSessions()`
returns the daemon's current `SessionSummary[]` (host wires it from the same source the
`session.list` command uses), and `onLifecycle(cb)` subscribes to lifecycle events (host
wires it via `manager.onEvent` filtering `type === "session.lifecycle"`). This keeps the
uplink unit-testable and decouples it from manager API details.

- [ ] **Step 1: Write failing tests**

`packages/daemon/src/uplink.test.ts`:

```typescript
import { EventEmitter } from "node:events";
import nacl from "tweetnacl";
import { describe, expect, it, vi } from "vitest";
import { RelayUplink, summaryToRegistrySession } from "./uplink.js";
import type { SessionSummary } from "@cadre/protocol";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const SUMMARY: SessionSummary = {
  sessionId: "s-1", machineId: "m-local", vendor: "claude", cwd: "C:/work",
  status: "running", startedAt: 1718000000000, lastSeq: 4, class: "app-managed",
};

function fakeRelay(machineId: string, kp: nacl.SignKeyPair) {
  // fetch fake: /auth/challenge -> nonce; /auth/verify -> token (signature must verify)
  const nonce = nacl.randomBytes(32);
  const fetchImpl = vi.fn(async (url: string, init?: { body?: string }) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, json: async () => ({ challengeId: "c-1", nonce: b64(nonce) }) };
    }
    if (url.endsWith("/auth/verify")) {
      const { signature } = JSON.parse(init!.body!) as { signature: string };
      const valid = nacl.sign.detached.verify(nonce, new Uint8Array(Buffer.from(signature, "base64")), kp.publicKey);
      return valid
        ? { ok: true, json: async () => ({ token: "jwt-token", principal: { kind: "machine", id: machineId } }) }
        : { ok: false, status: 401, json: async () => ({ error: "unauthorized" }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const socket = Object.assign(new EventEmitter(), {
    sent: [] as unknown[],
    connected: false,
    connect() { this.connected = true; queueMicrotask(() => this.emit("connect")); return this; },
    disconnect() { this.connected = false; },
  });
  const realEmit = socket.emit.bind(socket);
  (socket as unknown as { emit: (ev: string, payload?: unknown) => boolean }).emit = (ev, payload) => {
    if (ev === "uplink") { socket.sent.push(payload); return true; }
    return realEmit(ev, payload);
  };
  return { fetchImpl, socket };
}

describe("RelayUplink", () => {
  it("maps SessionSummary to RegistrySession with opaque meta", () => {
    const reg = summaryToRegistrySession(SUMMARY, "m-relay-id");
    expect(reg.sessionId).toBe("s-1");
    expect(reg.machineId).toBe("m-relay-id"); // relay-assigned id, not the local one
    expect(reg.status).toBe("running");
    expect(reg.class).toBe("app-managed");
    const meta = JSON.parse(Buffer.from(reg.encryptedMeta, "base64").toString());
    expect(meta).toEqual({ vendor: "claude", cwd: "C:/work" }); // placeholder blob; real E2E in 0b
  });

  it("authenticates and sends a hello snapshot on connect", async () => {
    const kp = nacl.sign.keyPair();
    const { fetchImpl, socket } = fakeRelay("m-relay-id", kp);
    const lifecycle = new EventEmitter();
    const uplink = new RelayUplink({
      relayUrl: "http://relay.test",
      machineId: "m-relay-id",
      secretKey: b64(kp.secretKey),
      publicKey: b64(kp.publicKey),
      listSessions: () => [SUMMARY],
      onLifecycle: (cb) => { lifecycle.on("event", cb); return () => lifecycle.off("event", cb); },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      socketFactory: () => socket as never,
    });
    await uplink.start();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(socket.sent).toHaveLength(1);
    const hello = socket.sent[0] as { type: string; sessions: { sessionId: string }[] };
    expect(hello.type).toBe("uplink.hello");
    expect(hello.sessions[0]!.sessionId).toBe("s-1");
  });

  it("forwards lifecycle deltas as upserts", async () => {
    const kp = nacl.sign.keyPair();
    const { fetchImpl, socket } = fakeRelay("m-relay-id", kp);
    const lifecycle = new EventEmitter();
    const uplink = new RelayUplink({
      relayUrl: "http://relay.test", machineId: "m-relay-id",
      secretKey: b64(kp.secretKey), publicKey: b64(kp.publicKey),
      listSessions: () => [],
      onLifecycle: (cb) => { lifecycle.on("event", cb); return () => lifecycle.off("event", cb); },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      socketFactory: () => socket as never,
    });
    await uplink.start();
    lifecycle.emit("event", { summary: SUMMARY });
    expect(socket.sent).toHaveLength(2); // hello + upsert
    const upsert = socket.sent[1] as { type: string; session: { sessionId: string; status: string } };
    expect(upsert.type).toBe("uplink.session.upsert");
    expect(upsert.session.status).toBe("running");
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @cadre/daemon test`
Expected: FAIL — `Cannot find module './uplink.js'`.
(Adjust the filter name to the daemon package's actual `name` field if it differs — check `packages/daemon/package.json`.)

- [ ] **Step 3: Implement**

`packages/daemon/src/uplink.ts`:

```typescript
import nacl from "tweetnacl";
import { io, type Socket } from "socket.io-client";
import type { RegistrySession, SessionSummary } from "@cadre/protocol";

export interface RelayUplinkOptions {
  relayUrl: string;
  machineId: string; // relay-assigned machine id (from `cadre pair`)
  publicKey: string; // base64 ed25519
  secretKey: string; // base64 ed25519
  listSessions: () => SessionSummary[];
  /** Subscribe to lifecycle changes; cb receives an object with the updated summary. Returns unsubscribe. */
  onLifecycle: (cb: (event: { summary: SessionSummary }) => void) => () => void;
  fetchImpl?: typeof fetch;
  socketFactory?: (url: string, token: string) => Socket;
}

const b64decode = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** Placeholder-encrypted metadata blob (real E2E key distribution lands in 0b). The relay treats it as opaque bytes. */
export function summaryToRegistrySession(summary: SessionSummary, relayMachineId: string): RegistrySession {
  const status = summary.status === "running" ? "running" : summary.status === "error" ? "error" : "ended";
  return {
    sessionId: summary.sessionId,
    machineId: relayMachineId,
    class: summary.class,
    status,
    encryptedMeta: Buffer.from(JSON.stringify({ vendor: summary.vendor, cwd: summary.cwd })).toString("base64"),
    updatedAt: Date.now(),
  };
}

export class RelayUplink {
  private socket?: Socket;
  private unsubscribe?: () => void;

  constructor(private readonly options: RelayUplinkOptions) {}

  async start(): Promise<void> {
    const { relayUrl, machineId, publicKey, secretKey } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;

    const challengeRes = await fetchImpl(`${relayUrl}/auth/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey }),
    });
    if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
    const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };

    const signature = b64(nacl.sign.detached(b64decode(nonce), b64decode(secretKey)));
    const verifyRes = await fetchImpl(`${relayUrl}/auth/verify`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId, signature }),
    });
    if (!verifyRes.ok) throw new Error(`relay auth failed: ${verifyRes.status}`);
    const { token } = (await verifyRes.json()) as { token: string };

    const socket = this.options.socketFactory
      ? this.options.socketFactory(relayUrl, token)
      : io(relayUrl, { auth: { token }, transports: ["websocket"] });
    this.socket = socket;

    socket.on("connect", () => {
      const sessions = this.options.listSessions().map((s) => summaryToRegistrySession(s, machineId));
      socket.emit("uplink", { type: "uplink.hello", sessions });
    });

    this.unsubscribe = this.options.onLifecycle((event) => {
      socket.emit("uplink", {
        type: "uplink.session.upsert",
        session: summaryToRegistrySession(event.summary, machineId),
      });
    });

    if (this.options.socketFactory) {
      // injected fakes are connected explicitly by tests
      (socket as unknown as { connect?: () => void }).connect?.();
      await new Promise((resolve) => setTimeout(resolve, 0)); // let the microtask 'connect' fire
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.socket?.disconnect();
  }
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/daemon test` → PASS. Then `pnpm install` at root (new daemon deps) and re-run.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/uplink.ts packages/daemon/src/uplink.test.ts packages/daemon/src/index.ts packages/daemon/package.json
git commit -m "feat(cadred): relay uplink — auth, hello snapshot, lifecycle deltas"
```

---

## Task 8: CLI `cadre pair` + daemon wiring

**Files:**
- Create: `packages/cli/src/pair.ts`
- Create: `packages/cli/src/pair.test.ts`
- Modify: `packages/cli/src/cli.ts` (extend `ParsedCommand` + parser)
- Modify: `packages/cli/src/bin.ts` (route `pair`)
- Modify: `packages/cli/src/host.ts` (start `RelayUplink` when `~/.cadre/relay.json` exists)
- Modify: `packages/cli/package.json` (add `"tweetnacl": "^1.0.3"`)

- [ ] **Step 1: Write failing tests**

`packages/cli/src/pair.ts` exports pinned now: `runPair(opts: { relayUrl: string; code: string; name: string; configDir: string; fetchImpl?: typeof fetch }): Promise<{ machineId: string; configPath: string }>` and `readRelayConfig(configDir: string): RelayConfig | null` with `RelayConfig = { relayUrl: string; machineId: string; publicKey: string; secretKey: string }`.

`packages/cli/src/pair.test.ts`:

```typescript
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readRelayConfig, runPair } from "./pair.js";

describe("cadre pair", () => {
  it("generates a keypair, enrolls, and persists relay.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-pair-"));
    const fetchImpl = vi.fn(async (url: string, init?: { body?: string }) => {
      expect(url).toBe("http://relay.test/enroll/machine");
      const body = JSON.parse(init!.body!) as { code: string; publicKey: string; name: string };
      expect(body.code).toBe("AB12CD34EF");
      expect(body.name).toBe("dev-box");
      expect(body.publicKey.length).toBeGreaterThan(20);
      return { ok: true, json: async () => ({ machineId: "m-relay-1", ownerUserId: "u-1" }) };
    });
    const result = await runPair({
      relayUrl: "http://relay.test", code: "AB12CD34EF", name: "dev-box",
      configDir: dir, fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.machineId).toBe("m-relay-1");
    const config = JSON.parse(readFileSync(result.configPath, "utf8"));
    expect(config).toEqual({
      relayUrl: "http://relay.test", machineId: "m-relay-1",
      publicKey: expect.any(String), secretKey: expect.any(String),
    });
    expect(readRelayConfig(dir)).toEqual(config);
  });

  it("returns null config when not paired", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-pair-"));
    expect(readRelayConfig(dir)).toBeNull();
  });

  it("surfaces enrollment failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-pair-"));
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: "invalid invite" }) }));
    await expect(
      runPair({ relayUrl: "http://relay.test", code: "EXPIRED000", name: "x", configDir: dir, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/invalid invite|400/);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre test` (the CLI package is named `cadre`)
Expected: FAIL — `Cannot find module './pair.js'`.

- [ ] **Step 3: Implement**

`packages/cli/src/pair.ts`:

```typescript
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import nacl from "tweetnacl";

export interface RelayConfig {
  relayUrl: string;
  machineId: string;
  publicKey: string; // base64
  secretKey: string; // base64
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

export function relayConfigPath(configDir: string): string {
  return join(configDir, "relay.json");
}

export function readRelayConfig(configDir: string): RelayConfig | null {
  try {
    return JSON.parse(readFileSync(relayConfigPath(configDir), "utf8")) as RelayConfig;
  } catch {
    return null;
  }
}

export async function runPair(opts: {
  relayUrl: string; code: string; name: string; configDir: string; fetchImpl?: typeof fetch;
}): Promise<{ machineId: string; configPath: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const relayUrl = opts.relayUrl.replace(/\/$/, "");
  const keyPair = nacl.sign.keyPair();
  const res = await fetchImpl(`${relayUrl}/enroll/machine`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: opts.code, publicKey: b64(keyPair.publicKey), name: opts.name }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`pairing failed (${res.status}): ${body.error ?? "unknown error"}`);
  }
  const { machineId } = (await res.json()) as { machineId: string };
  const config: RelayConfig = {
    relayUrl, machineId, publicKey: b64(keyPair.publicKey), secretKey: b64(keyPair.secretKey),
  };
  mkdirSync(opts.configDir, { recursive: true });
  const configPath = relayConfigPath(opts.configDir);
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { machineId, configPath };
}
```

- [ ] **Step 4: Wire the CLI command and daemon startup**

In `packages/cli/src/cli.ts`, extend the `ParsedCommand` union with:

```typescript
  | { cmd: "pair"; url: string; code: string; name: string }
```

and add to `parseCliArgs()` (mirroring the existing `up`/`spawn` parsing with `util.parseArgs`):

```typescript
if (sub === "pair") {
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true,
    options: { name: { type: "string" } },
  });
  const [url, code] = positionals;
  if (!url || !code) return { cmd: "error", message: "usage: cadre pair <relay-url> <code> [--name <machine-name>]" };
  return { cmd: "pair", url, code, name: values.name ?? hostname() };
}
```

(Import `hostname` from `node:os`. Adapt the destructuring to the file's existing parseArgs idiom — keep the usage-error convention.)

In `packages/cli/src/bin.ts`, route the new command (default config dir `join(homedir(), ".cadre")`):

```typescript
if (parsed.cmd === "pair") {
  const { machineId, configPath } = await runPair({
    relayUrl: parsed.url, code: parsed.code, name: parsed.name,
    configDir: join(homedir(), ".cadre"),
  });
  io.out(`paired as machine ${machineId}; config written to ${configPath}`);
  return;
}
```

In `packages/cli/src/host.ts` (inside `createSessionHostHandle()`, after the manager is constructed), start the uplink when paired — wiring the two accessors from the manager's public surface:

```typescript
import { RelayUplink } from "@cadre/daemon";
import { readRelayConfig } from "./pair.js";

const relayConfig = readRelayConfig(join(homedir(), ".cadre"));
let uplink: RelayUplink | undefined;
if (relayConfig) {
  uplink = new RelayUplink({
    relayUrl: relayConfig.relayUrl,
    machineId: relayConfig.machineId,
    publicKey: relayConfig.publicKey,
    secretKey: relayConfig.secretKey,
    listSessions: () => manager.listSessions(), // adapt to the manager's actual session.list source
    onLifecycle: (cb) =>
      manager.onEvent((event) => {
        if (event.type === "session.lifecycle") cb({ summary: event.summary });
      }),
    });
  uplink.start().catch((err) => console.error("[cadred] relay uplink failed:", err));
}
```

**Adaptation note (one known unknown):** the exact manager accessor backing `session.list` must be confirmed in `packages/daemon/src/manager.ts` at implementation time. If no public `listSessions()` exists, derive it the way the `session.list` command handler does (the handler is in `manager.handle()`); add a thin public method to `SessionManager` if needed (one-liner returning the same summaries). Record whichever was true in the commit body. Also ensure the uplink stops in the host handle's existing shutdown path (`uplink?.stop()`).

- [ ] **Step 5: Run to verify pass**

Run: `pnpm --filter cadre test` → PASS (pair tests + existing CLI tests).
Run: `pnpm -r test` → all packages green.

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/pair.ts packages/cli/src/pair.test.ts packages/cli/src/cli.ts packages/cli/src/bin.ts packages/cli/src/host.ts packages/cli/package.json
git commit -m "feat(cli): cadre pair + uplink startup when paired"
```

---

## Task 9: Deployment — docker-compose + coturn

**Files:**
- Create: `deploy/docker-compose.yml`
- Create: `deploy/relay.Dockerfile`
- Create: `deploy/coturn/turnserver.conf`
- Create: `deploy/.env.example`
- Create: `deploy/README.md`

- [ ] **Step 1: Write the compose stack**

`deploy/docker-compose.yml`:

```yaml
services:
  relay:
    build: { context: .., dockerfile: deploy/relay.Dockerfile }
    ports: ["8787:8787"]
    environment:
      DATABASE_URL: postgresql://cadre:${POSTGRES_PASSWORD}@postgres:5432/cadre
      REDIS_URL: redis://redis:6379
      RELAY_JWT_SECRET: ${RELAY_JWT_SECRET}
      CADRE_BOOTSTRAP_ADMIN_PUBKEY: ${CADRE_BOOTSTRAP_ADMIN_PUBKEY}
    depends_on: [postgres, redis]
    restart: unless-stopped

  postgres:
    image: postgres:17-alpine
    environment:
      POSTGRES_USER: cadre
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: cadre
    volumes: ["pgdata:/var/lib/postgresql/data"]
    restart: unless-stopped

  redis:
    image: redis:7-alpine
    restart: unless-stopped

  # Idle until Phase 4 (SDP/TURN surface); config follows the NAT-spike runbook.
  coturn:
    image: coturn/coturn:4
    network_mode: host  # TURN needs the real interfaces + relay port range
    volumes: ["./coturn/turnserver.conf:/etc/coturn/turnserver.conf:ro"]
    restart: unless-stopped

volumes:
  pgdata:
```

`deploy/relay.Dockerfile`:

```dockerfile
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/relay/package.json packages/relay/
RUN pnpm install --frozen-lockfile --filter cadre-relay... 
COPY packages/protocol packages/protocol
COPY packages/relay packages/relay
RUN pnpm --filter @cadre/protocol build && pnpm --filter cadre-relay exec prisma generate && pnpm --filter cadre-relay build

FROM node:22-alpine
RUN corepack enable
WORKDIR /repo
COPY --from=build /repo .
WORKDIR /repo/packages/relay
EXPOSE 8787
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]
```

`deploy/coturn/turnserver.conf` (NAT-spike runbook; long-term creds are placeholders until Phase 4 wires ephemeral REST credentials):

```
listening-port=3478
fingerprint
lt-cred-mech
user=cadre:CHANGE_ME_BEFORE_PHASE4
realm=cadre
min-port=49160
max-port=49200
no-cli
# On cloud hosts with 1:1 NAT, set: external-ip=<PUBLIC_IP>/<PRIVATE_IP>
```

`deploy/.env.example`:

```
POSTGRES_PASSWORD=change-me
RELAY_JWT_SECRET=change-me-to-32-plus-random-chars!!
CADRE_BOOTSTRAP_ADMIN_PUBKEY=base64-ed25519-public-key-of-first-admin
```

`deploy/README.md`:

```markdown
# CADRE self-host stack

1. `cp .env.example .env` and fill in real values (admin pubkey: generate a keypair
   with the desktop client or `node -e "const n=require('tweetnacl');const k=n.sign.keyPair();console.log(Buffer.from(k.publicKey).toString('base64'))"`
   — keep the secret key!).
2. `docker compose up -d`
3. Relay: http://<host>:8787 · Postgres/Redis internal · coturn idles until Phase 4.

First migration runs automatically on relay start (`prisma migrate deploy`).
Create the initial Prisma migration in dev: `pnpm --filter cadre-relay exec prisma migrate dev --name init`
(requires a reachable DATABASE_URL; commit the generated `prisma/migrations/`).
```

- [ ] **Step 2: Validate compose syntax + create the initial migration**

Run: `docker compose -f deploy/docker-compose.yml config` (with a populated `deploy/.env`)
Expected: renders without errors. If Docker is unavailable on this machine, record that and rely on Task 10's live run for validation.

Run (against any reachable Postgres, e.g. `docker compose -f deploy/docker-compose.yml up -d postgres`):
`DATABASE_URL=postgresql://cadre:<pw>@localhost:5432/cadre pnpm --filter cadre-relay exec prisma migrate dev --name init`
Expected: `prisma/migrations/<ts>_init/` created. Commit it.

- [ ] **Step 3: Commit**

```bash
git add deploy packages/relay/prisma
git commit -m "build(relay): docker-compose self-host stack + initial migration"
```

---

## Task 10: Live integration test + wrap-up

**Files:**
- Create: `packages/relay/src/relay.live.test.ts`
- Modify: `DESIGN.md` (§11 progress note)
- Modify: `README.md` (mention the relay package + deploy stack, matching its existing component list style)

- [ ] **Step 1: Write the live test (gated, full loop)**

`packages/relay/src/relay.live.test.ts`:

```typescript
// Live integration: requires a real Postgres (DATABASE_URL) — e.g.
//   docker compose -f deploy/docker-compose.yml up -d postgres
//   CADRE_LIVE_RELAY=1 DATABASE_URL=postgresql://cadre:pw@localhost:5432/cadre pnpm --filter cadre-relay test:live
import { PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import { io as ioc } from "socket.io-client";
import nacl from "tweetnacl";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { RelayAuth } from "./auth.js";
import { b64, b64decode } from "./crypto.js";
import { attachLive } from "./live.js";
import { PrismaRelayStore } from "./store-prisma.js";

const RUN = process.env.CADRE_LIVE_RELAY === "1" && !!process.env.DATABASE_URL;

describe.skipIf(!RUN)("relay live (Postgres)", () => {
  const SECRET = new TextEncoder().encode("live-test-secret-32-plus-chars-long!!");
  const adminKp = nacl.sign.keyPair();
  const machineKp = nacl.sign.keyPair();
  let prisma: PrismaClient;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let port: number;

  beforeAll(async () => {
    prisma = new PrismaClient();
    // isolated run: wipe relay tables (live DB is dedicated to this test stack)
    await prisma.session.deleteMany();
    await prisma.invite.deleteMany();
    await prisma.machine.deleteMany();
    await prisma.user.deleteMany();
    const store = new PrismaRelayStore(prisma);
    const online = new Set<string>();
    app = await buildApp({
      store, auth: new RelayAuth(SECRET), online,
      bootstrapAdminPublicKey: b64(adminKp.publicKey), inviteTtlMs: 900_000,
    });
    await app.ready();
    const io = new Server(app.server);
    attachLive(io, { store, auth: new RelayAuth(SECRET), online });
    await app.listen({ host: "127.0.0.1", port: 0 });
    port = (app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  async function authToken(kp: nacl.SignKeyPair): Promise<string> {
    const ch = await fetch(`http://127.0.0.1:${port}/auth/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: b64(kp.publicKey) }),
    }).then((r) => r.json());
    const signature = b64(nacl.sign.detached(b64decode(ch.nonce), kp.secretKey));
    const v = await fetch(`http://127.0.0.1:${port}/auth/verify`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId: ch.challengeId, signature }),
    });
    expect(v.status).toBe(200);
    return (await v.json()).token;
  }

  it("runs the full loop: bootstrap → invite → pair → uplink → registry visible", async () => {
    const adminToken = await authToken(adminKp);
    const invite = await fetch(`http://127.0.0.1:${port}/invites`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ kind: "machine" }),
    }).then((r) => r.json());
    const enroll = await fetch(`http://127.0.0.1:${port}/enroll/machine`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: invite.code, publicKey: b64(machineKp.publicKey), name: "live-box" }),
    });
    expect(enroll.status).toBe(200);
    const { machineId } = await enroll.json();

    const machineToken = await authToken(machineKp);
    const client = ioc(`http://127.0.0.1:${port}`, { auth: { token: adminToken }, transports: ["websocket"] });
    await new Promise((resolve) => client.once("connect", resolve));
    const sawUpsert = new Promise<{ type: string }>((resolve) => {
      client.on("registry", (ev: { type: string }) => {
        if (ev.type === "registry.session.upsert") resolve(ev);
      });
    });
    const machine = ioc(`http://127.0.0.1:${port}`, { auth: { token: machineToken }, transports: ["websocket"] });
    await new Promise((resolve) => machine.once("connect", resolve));
    machine.emit("uplink", {
      type: "uplink.hello",
      sessions: [{
        sessionId: "live-s-1", machineId, class: "app-managed", status: "running",
        encryptedMeta: "blob", updatedAt: Date.now(),
      }],
    });
    expect((await sawUpsert).type).toBe("registry.session.upsert");

    const sessions = await fetch(`http://127.0.0.1:${port}/machines/${machineId}/sessions`, {
      headers: { authorization: `Bearer ${adminToken}` },
    }).then((r) => r.json());
    expect(sessions).toHaveLength(1);
    expect(sessions[0].sessionId).toBe("live-s-1");

    client.disconnect();
    machine.disconnect();
  }, 30_000);
});
```

- [ ] **Step 2: Run it live**

```bash
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d postgres
DATABASE_URL=postgresql://cadre:<pw>@localhost:5432/cadre pnpm --filter cadre-relay exec prisma migrate deploy
CADRE_LIVE_RELAY=1 DATABASE_URL=postgresql://cadre:<pw>@localhost:5432/cadre pnpm --filter cadre-relay test:live
```

Expected: PASS. Also verify the gate: `pnpm --filter cadre-relay test` (no env) skips the live suite.

- [ ] **Step 3: Update docs**

- `DESIGN.md` §11: append to the **Progress** paragraph block a note that Phase 0a (relay core: keypair auth, enrollment, registry, daemon uplink, `cadre pair`, docker-compose self-host stack) is done, pointing at the 0a spec; note 0b/0c pending.
- `README.md`: add `cadre-relay` to the component list (match existing phrasing style).

- [ ] **Step 4: Full regression + commit**

Run: `pnpm -r test`
Expected: all packages green (live suites skipped without env).

```bash
git add packages/relay/src/relay.live.test.ts DESIGN.md README.md
git commit -m "feat(relay): live integration test; record Phase 0a progress"
```

---

## Notes for the implementer

- **Order matters:** Tasks 1→5 are strictly sequential (each builds on the previous). Task 6 needs 1–5; Task 7 needs 1; Task 8 needs 7; Task 9 is independent after 6; Task 10 needs everything.
- **Two known unknowns, both flagged inline:** the daemon package's exact `name` for `--filter` (Task 7 Step 2) and the manager accessor backing `session.list` (Task 8 Step 4). Confirm against the code, adapt minimally, record in the commit body. Everything else is pinned.
- **Secrets discipline:** no real keys/secrets in tests or fixtures beyond generated-at-runtime nacl pairs; `.env` files are gitignored (verify `deploy/.env` is not staged — only `.env.example`).
- **Windows dev note:** the repo runs on Windows + bash; Prisma + Docker steps (Tasks 9–10) need Docker Desktop running. If unavailable, complete the code tasks and mark Task 9 Step 2 / Task 10 Step 2 as pending with a note — do NOT fake the live evidence.
- **No relay forwarding code:** if you find yourself routing `ClientCommand`/`DaemonEvent` traffic through the relay, stop — that is 0b. The 0a relay only knows auth, registry, and uplink advertisements.
