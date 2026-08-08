# U1: Accounts Core — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans`. **In autonomous mode:** dispatch each coding task to **Codex** (`mcp__codex__codex`, `model: gpt-5.5`, `sandbox: danger-full-access`, `approval-policy: never`, `cwd` = repo root); Claude does the two-stage review.

**Goal:** Land the account scaffold from §3/§4 of `docs/superpowers/specs/2026-06-25-user-system-design.md` — `User` augmented with email/password, a new `Device` model, browser-flow scaffolding tables, the register/login/verify/refresh REST surface, and pluggable email transport. **Scope is U1 only**: the `User.publicKey` legacy column stays (it gets retired in U2's §8 migration), and Workspaces/Projects/Auth-Keys/web pages live in later phases.

**Architecture:** All changes are in `packages/relay` and `packages/protocol`. Prisma schema gains `Device`, `EmailVerification`, `RefreshToken`, plus `User.email?`/`User.passwordHash?`/`User.emailVerifiedAt?` columns. Argon2id hashing lives in a new `packages/relay/src/password.ts`; an `EmailTransport` interface in `packages/relay/src/email.ts` ships `console` + `smtp` implementations. The §11.1 two-store rule is preserved: every new store method lives on the `RelayStore` interface, the `InMemoryRelayStore`, **and** `PrismaRelayStore`, with `store.test.ts` cases that run against both. JWT access tokens are issued via the existing `RelayAuth.issueToken({kind:"user", id})`; refresh tokens are random 32-byte values stored hashed in `RefreshToken`.

**Tech Stack:** TypeScript, Fastify, Prisma 6, jose (JWT, already present), `@node-rs/argon2` (new), `nodemailer` (new), zod, vitest.

**Defaults (§12 of the spec):** `REQUIRE_EMAIL_VERIFICATION=false`, `EMAIL_TRANSPORT=console` (logs the verification link), `ACCESS_TOKEN_TTL=3600`, `REFRESH_TOKEN_TTL=2592000`, `WEB_BASE_URL=http://localhost:8787`.

**External prerequisites confirmed:** scratch Postgres up at `postgres://cadre:cadre@localhost:55432/cadre`; export `DATABASE_URL` to that value before running any Prisma command. Codex MCP reachable.

**Self-review (after writing):** Verified each U1 bullet in §9 of the spec is covered:
- "User/Device models + migration scaffold" → T2 (schema) + T3/T4 (rows + impls).
- "register/login/verify, argon2id" → T5 (password) + T7 (register/verify) + T8 (login).
- "access+refresh tokens" → T8.
- "EmailTransport (console+smtp), REQUIRE_EMAIL_VERIFICATION toggle" → T6 + T10.
- "/auth/devices" → T9.
- "Tests" → unit cases per task; T11 wraps with an end-to-end happy-path test + gate.

No placeholders. Type names consistent: `UserRow` gains `email?:string; passwordHash?:string; emailVerifiedAt?:number;` (epoch ms, matching existing `lastSeenAt`), `DeviceRow`, `EmailVerificationRow`, `RefreshTokenRow`. Method names consistent across interface, in-memory, and Prisma: `findUserByEmail`, `createUserWithPassword`, `setUserEmailVerified`, `createDevice`, `listDevices(userId)`, `revokeDevice`, `findDeviceByPublicKey`, `createEmailVerification`, `consumeEmailVerification`, `createRefreshToken`, `findRefreshToken`, `revokeRefreshToken`.

---

## File map

**Create**
- `packages/relay/src/password.ts` — `hashPassword(plain)` + `verifyPassword(hash, plain)`
- `packages/relay/src/password.test.ts` — round-trip + tamper test
- `packages/relay/src/email.ts` — `EmailTransport` interface; `ConsoleEmailTransport`, `SmtpEmailTransport`
- `packages/relay/src/email.test.ts` — Console transport logs the message; Smtp transport hands the right envelope to nodemailer (use injectable factory)
- `packages/relay/prisma/migrations/<timestamp>_user_accounts/migration.sql` — produced by `prisma migrate dev`
- `packages/relay/src/auth.routes.test.ts` — REST integration tests for the new routes (vitest + `app.inject`)

**Modify**
- `packages/protocol/src/relay.ts` — add `RegisterRequest`, `LoginRequest`, `LoginResponse`, `RefreshRequest`, `RefreshResponse`, `DeviceRegisterRequest`, `DeviceInfo`
- `packages/relay/prisma/schema.prisma` — augment `User`; add `Device`, `EmailVerification`, `RefreshToken`
- `packages/relay/src/store.ts` — `UserRow` augmentation; `DeviceRow`, `EmailVerificationRow`, `RefreshTokenRow`; new interface methods; `InMemoryRelayStore` impls
- `packages/relay/src/store-prisma.ts` — matching Prisma impls
- `packages/relay/src/store.test.ts` — extend the suite so cases run against both stores (follow the file's existing pattern of one shared `describe` block, or two parallel blocks — match what's there)
- `packages/relay/src/app.ts` — new routes; `AppDeps` gains `email: EmailTransport`, `requireEmailVerification: boolean`, `accessTokenTtlSeconds: number`, `refreshTokenTtlSeconds: number`, `webBaseUrl: string`
- `packages/relay/src/server.ts` — read new env vars; build the transport + ttls; pass through `AppDeps`
- `packages/relay/package.json` — add deps `@node-rs/argon2`, `nodemailer`; add devDep `@types/nodemailer`

---

### Task 1: Protocol — auth request/response schemas

**Files:**
- Modify: `packages/protocol/src/relay.ts`
- Modify: `packages/protocol/src/relay.test.ts` (add round-trip cases)

- [ ] **Step 1: Append the schemas** to `relay.ts`, near the bottom (after `MachineShareInfo`, before `UplinkMessage`). Use the existing zod conventions (e.g. `z.string().min(1)` for non-empty strings, reuse `UserId`, `Timestamp`):

```ts
// ---- accounts (U1) ----
export const DeviceKind = z.enum(["cli", "desktop", "web"]);
export type DeviceKind = z.infer<typeof DeviceKind>;

export const RegisterRequest = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  displayName: z.string().min(1),
});
export type RegisterRequest = z.infer<typeof RegisterRequest>;

export const RegisterResponse = z.object({
  userId: UserId,
  emailVerificationRequired: z.boolean(),
});
export type RegisterResponse = z.infer<typeof RegisterResponse>;

export const LoginRequest = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const LoginResponse = z.object({
  token: z.string(),
  refreshToken: z.string(),
  userId: UserId,
  displayName: z.string(),
});
export type LoginResponse = z.infer<typeof LoginResponse>;

export const RefreshRequest = z.object({ refreshToken: z.string().min(1) });
export type RefreshRequest = z.infer<typeof RefreshRequest>;

export const RefreshResponse = z.object({ token: z.string(), refreshToken: z.string() });
export type RefreshResponse = z.infer<typeof RefreshResponse>;

export const LogoutRequest = z.object({ refreshToken: z.string().min(1) });
export type LogoutRequest = z.infer<typeof LogoutRequest>;

export const DeviceRegisterRequest = z.object({
  publicKey: z.string().min(1),
  kind: DeviceKind,
  name: z.string().min(1),
});
export type DeviceRegisterRequest = z.infer<typeof DeviceRegisterRequest>;

export const DeviceInfo = z.object({
  deviceId: z.string(),
  publicKey: z.string(),
  kind: DeviceKind,
  name: z.string(),
  createdAt: Timestamp,
  lastSeenAt: Timestamp,
  revokedAt: Timestamp.nullable(),
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;
```

- [ ] **Step 2: Add round-trip tests** to `relay.test.ts` mirroring the file's existing style:

```ts
describe("U1 account schemas", () => {
  it("validates RegisterRequest", () => {
    expect(RegisterRequest.parse({ email: "a@b.co", password: "longpass1", displayName: "A" }))
      .toMatchObject({ email: "a@b.co" });
    expect(RegisterRequest.safeParse({ email: "x", password: "1", displayName: "" }).success).toBe(false);
  });
  it("validates LoginRequest / LoginResponse", () => {
    LoginRequest.parse({ email: "a@b.co", password: "x" });
    LoginResponse.parse({ token: "t", refreshToken: "r", userId: "u", displayName: "A" });
  });
  it("validates DeviceRegisterRequest + DeviceInfo", () => {
    DeviceRegisterRequest.parse({ publicKey: "pk", kind: "desktop", name: "Lap" });
    DeviceInfo.parse({ deviceId: "d", publicKey: "pk", kind: "cli", name: "n", createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), revokedAt: null });
  });
});
```

- [ ] **Step 3: Test, typecheck**

Run:
- `pnpm --filter @cadre/protocol test`
- `pnpm --filter @cadre/protocol typecheck`

Both green.

- [ ] **Step 4: Commit**

```
git add packages/protocol/src/relay.ts packages/protocol/src/relay.test.ts
git commit -m "feat(protocol): add U1 account schemas (register/login/refresh/device)"
```

---

### Task 2: Prisma schema + migration

**Why:** The store interface and route handlers can't compile until the Prisma types exist. Run the migration against the scratch DB once, commit the generated SQL.

**Files:**
- Modify: `packages/relay/prisma/schema.prisma`
- Modify: `packages/relay/package.json` (add deps `@node-rs/argon2`, `nodemailer`; devDep `@types/nodemailer`)
- Created (by Prisma): `packages/relay/prisma/migrations/<timestamp>_user_accounts/migration.sql`

- [ ] **Step 1: Add the new fields to `User`:**

```prisma
model User {
  id              String    @id @default(cuid())
  publicKey       String    @unique
  displayName     String
  isAdmin         Boolean   @default(false)
  email           String?   @unique
  passwordHash    String?
  emailVerifiedAt DateTime?
  createdAt       DateTime  @default(now())
  machines        Machine[]
  invites         Invite[]
  devices         Device[]
  refreshTokens   RefreshToken[]
  emailVerifs     EmailVerification[]
}
```

(`createdAt` is also new — older `User` rows do not have one. Keep `@default(now())` so Prisma can backfill on existing rows; do **not** require it.)

- [ ] **Step 2: Add the new models** at the bottom of `schema.prisma`:

```prisma
model Device {
  id         String   @id @default(cuid())
  userId     String
  user       User     @relation(fields: [userId], references: [id])
  publicKey  String   @unique
  kind       String   // "cli" | "desktop" | "web"
  name       String
  createdAt  DateTime @default(now())
  lastSeenAt DateTime @default(now())
  revokedAt  DateTime?

  @@index([userId])
}

model EmailVerification {
  tokenHash  String   @id
  userId     String
  user       User     @relation(fields: [userId], references: [id])
  expiresAt  DateTime
  consumedAt DateTime?

  @@index([userId])
}

model RefreshToken {
  tokenHash String   @id
  userId    String
  user      User     @relation(fields: [userId], references: [id])
  deviceId  String?
  expiresAt DateTime
  revokedAt DateTime?
  createdAt DateTime @default(now())

  @@index([userId])
}
```

- [ ] **Step 3: Add the new dependencies** to `packages/relay/package.json`:

```jsonc
// in "dependencies"
"@node-rs/argon2": "^1.7.0",
"nodemailer": "^6.9.0",
```

```jsonc
// in "devDependencies"
"@types/nodemailer": "^6.4.0",
```

Run from repo root: `pnpm install`.

- [ ] **Step 4: Generate and apply the migration.**

```bash
export DATABASE_URL="postgres://cadre:cadre@localhost:55432/cadre"
cd packages/relay
npx prisma migrate dev --name user_accounts
npx prisma generate
cd -
```

If `npx prisma migrate dev` errors with `P1001`/`P1003`, the DB is unreachable — investigate before re-running. The generated SQL must end up at `packages/relay/prisma/migrations/<ts>_user_accounts/migration.sql`; commit it along with the schema.

- [ ] **Step 5: Confirm Prisma typecheck**

Run: `pnpm --filter cadre-relay typecheck`
Expected: clean (now that `Device`/`EmailVerification`/`RefreshToken` types exist in the generated client).

- [ ] **Step 6: Commit**

```
git add packages/relay/prisma/schema.prisma packages/relay/prisma/migrations/ packages/relay/package.json pnpm-lock.yaml
git commit -m "feat(relay): add User account columns + Device/EmailVerification/RefreshToken models"
```

---

### Task 3: Store interface + InMemoryRelayStore + two-store test cases

**Why:** Per §11.1, every new method lives on the interface, both implementations, and `store.test.ts` runs the same suite against both. Get the in-memory side green here; Task 4 mirrors it in Prisma.

**Files:**
- Modify: `packages/relay/src/store.ts`
- Modify: `packages/relay/src/store.test.ts`

- [ ] **Step 1: Augment `UserRow`** (the existing in-memory row type):

```ts
export type UserRow = {
  id: string;
  publicKey: string;
  displayName: string;
  isAdmin: boolean;
  email?: string;
  passwordHash?: string;
  emailVerifiedAt?: number;        // epoch ms; absent = unverified
  createdAt?: number;              // epoch ms
};
```

(Keep `publicKey` required for backward compatibility with the existing key-based flow; the U2 §8 migration retires it later.)

- [ ] **Step 2: Add three new row types** below `ShareRow`:

```ts
export type DeviceKind = "cli" | "desktop" | "web";

export type DeviceRow = {
  id: string;
  userId: string;
  publicKey: string;
  kind: DeviceKind;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
};

export type EmailVerificationRow = {
  tokenHash: string;
  userId: string;
  expiresAt: number;
  consumedAt?: number;
};

export type RefreshTokenRow = {
  tokenHash: string;
  userId: string;
  deviceId?: string;
  expiresAt: number;
  revokedAt?: number;
  createdAt: number;
};
```

- [ ] **Step 3: Extend `RelayStore`** with the new method signatures. Add immediately after the existing methods:

```ts
findUserByEmail(email: string): Promise<UserRow | null>;
createUserWithPassword(input: {
  email: string;
  passwordHash: string;
  displayName: string;
  publicKey: string;            // placeholder until U2 §8 migration retires this column
  emailVerifiedAt?: number;
}): Promise<UserRow>;
setUserEmailVerified(userId: string, now: number): Promise<UserRow | null>;
createDevice(input: {
  userId: string;
  publicKey: string;
  kind: DeviceKind;
  name: string;
}): Promise<DeviceRow>;
findDeviceByPublicKey(publicKey: string): Promise<DeviceRow | null>;
listDevices(userId: string): Promise<DeviceRow[]>;
revokeDevice(deviceId: string, now: number): Promise<DeviceRow | null>;
createEmailVerification(input: {
  tokenHash: string;
  userId: string;
  expiresAt: number;
}): Promise<EmailVerificationRow>;
consumeEmailVerification(tokenHash: string, now: number): Promise<EmailVerificationRow | null>;
createRefreshToken(input: {
  tokenHash: string;
  userId: string;
  deviceId?: string;
  expiresAt: number;
}): Promise<RefreshTokenRow>;
findRefreshToken(tokenHash: string): Promise<RefreshTokenRow | null>;
revokeRefreshToken(tokenHash: string, now: number): Promise<RefreshTokenRow | null>;
```

- [ ] **Step 4: Implement all of these in `InMemoryRelayStore`.**

Pattern (follow the existing helpers' style):

```ts
private readonly devices = new Map<string, DeviceRow>();
private readonly emailVerifications = new Map<string, EmailVerificationRow>();
private readonly refreshTokens = new Map<string, RefreshTokenRow>();

async findUserByEmail(email: string): Promise<UserRow | null> {
  return [...this.users.values()].find((u) => u.email === email) ?? null;
}

async createUserWithPassword(input: { email: string; passwordHash: string; displayName: string; publicKey: string; emailVerifiedAt?: number }): Promise<UserRow> {
  const user: UserRow = {
    id: randomUUID(), email: input.email, passwordHash: input.passwordHash,
    displayName: input.displayName, publicKey: input.publicKey,
    isAdmin: false, createdAt: Date.now(),
    ...(input.emailVerifiedAt !== undefined ? { emailVerifiedAt: input.emailVerifiedAt } : {}),
  };
  this.users.set(user.id, user);
  return { ...user };
}

async setUserEmailVerified(userId: string, now: number): Promise<UserRow | null> {
  const user = this.users.get(userId);
  if (!user) return null;
  user.emailVerifiedAt = now;
  return { ...user };
}

async createDevice(input: { userId: string; publicKey: string; kind: DeviceKind; name: string }): Promise<DeviceRow> {
  const row: DeviceRow = { id: randomUUID(), ...input, createdAt: Date.now(), lastSeenAt: Date.now() };
  this.devices.set(row.id, row);
  return { ...row };
}

async findDeviceByPublicKey(publicKey: string): Promise<DeviceRow | null> {
  return [...this.devices.values()].find((d) => d.publicKey === publicKey && !d.revokedAt) ?? null;
}

async listDevices(userId: string): Promise<DeviceRow[]> {
  return [...this.devices.values()].filter((d) => d.userId === userId).map((d) => ({ ...d }));
}

async revokeDevice(deviceId: string, now: number): Promise<DeviceRow | null> {
  const row = this.devices.get(deviceId);
  if (!row) return null;
  row.revokedAt = now;
  return { ...row };
}

async createEmailVerification(input: { tokenHash: string; userId: string; expiresAt: number }): Promise<EmailVerificationRow> {
  const row: EmailVerificationRow = { ...input };
  this.emailVerifications.set(row.tokenHash, row);
  return { ...row };
}

async consumeEmailVerification(tokenHash: string, now: number): Promise<EmailVerificationRow | null> {
  const row = this.emailVerifications.get(tokenHash);
  if (!row || row.consumedAt !== undefined || row.expiresAt <= now) return null;
  row.consumedAt = now;
  return { ...row };
}

async createRefreshToken(input: { tokenHash: string; userId: string; deviceId?: string; expiresAt: number }): Promise<RefreshTokenRow> {
  const row: RefreshTokenRow = { ...input, createdAt: Date.now() };
  this.refreshTokens.set(row.tokenHash, row);
  return { ...row };
}

async findRefreshToken(tokenHash: string): Promise<RefreshTokenRow | null> {
  const row = this.refreshTokens.get(tokenHash);
  return row ? { ...row } : null;
}

async revokeRefreshToken(tokenHash: string, now: number): Promise<RefreshTokenRow | null> {
  const row = this.refreshTokens.get(tokenHash);
  if (!row) return null;
  row.revokedAt = now;
  return { ...row };
}
```

- [ ] **Step 5: Add `store.test.ts` cases** for the new methods.

Existing structure: the file currently only exercises `InMemoryRelayStore`. **Refactor the new cases into a shared `runStoreSuite(makeStore: () => Promise<RelayStore>)` function** so Task 4 can call it from a Prisma-backed test too. Move the new cases into that runner; keep the existing tests untouched (they can call the runner under the same `InMemoryRelayStore` invocation, or stay alongside — your choice; do not break them).

Add cases (the assertions, not full code — write each case explicitly with `expect(...)` calls):
- `createUserWithPassword` then `findUserByEmail` returns the user; `findUserByEmail("missing")` returns null.
- `setUserEmailVerified(id, t)` sets `emailVerifiedAt`; returns null for unknown id.
- `createDevice` + `findDeviceByPublicKey` round-trip; `revokeDevice` makes `findDeviceByPublicKey` return null (revoked devices are hidden from key lookup).
- `listDevices(userId)` returns devices in any order, but limited to that user.
- `createEmailVerification` → `consumeEmailVerification` succeeds once and fails on second consume; expired tokens never consume.
- `createRefreshToken` → `findRefreshToken` round-trip; `revokeRefreshToken` sets `revokedAt`.

Run: `pnpm --filter cadre-relay test -- store`
Expected: PASS (in-memory side only — Task 4 brings Prisma online).

- [ ] **Step 6: Typecheck**

Run: `pnpm --filter cadre-relay typecheck`
Expected: FAIL — `PrismaRelayStore` doesn't yet implement the new interface methods. That's expected; Task 4 fixes it. **Skip the typecheck gate for this commit** and call it out in the message.

- [ ] **Step 7: Commit**

```
git add packages/relay/src/store.ts packages/relay/src/store.test.ts
git commit -m "feat(relay): U1 store interface + in-memory impl for accounts (Prisma in next commit)"
```

---

### Task 4: PrismaRelayStore implementations

**Files:**
- Modify: `packages/relay/src/store-prisma.ts`
- Modify: `packages/relay/src/store.test.ts` (add Prisma-backed run of the shared suite if the live DB is reachable; gate behind `DATABASE_URL`)

- [ ] **Step 1: Implement each new interface method** on `PrismaRelayStore`. Match the in-memory semantics. Use the existing `to*` helpers as a template; add `toDevice`, `toEmailVerification`, `toRefreshToken` mappers (Date → number for `*At` fields). Helpful patterns from the existing file:
  - Optional columns: omit absent values from the row literal (do **not** set `undefined` keys).
  - Idempotent-keyed upserts: use `prisma.<model>.upsert` keyed by the primary key.
  - Consume-once semantics (verification, refresh-token): use `prisma.$transaction(async (tx) => …)` to read-then-mark, returning `null` when the row is already consumed/expired/revoked.

- [ ] **Step 2: Make `findUserByPublicKey` / `findUserByEmail` / `findUserById` return the new optional fields** (epoch-ms for `emailVerifiedAt`, `passwordHash`, `email`, `createdAt`) when present. Existing call sites tolerate the extra fields.

- [ ] **Step 3: Add a Prisma-backed pass** of the shared `runStoreSuite` in `store.test.ts`:

```ts
import { PrismaClient } from "@prisma/client";
import { PrismaRelayStore } from "./store-prisma.js";

const DB_URL = process.env.DATABASE_URL;
(DB_URL ? describe : describe.skip)("PrismaRelayStore (DB live)", () => {
  let prisma: PrismaClient;
  beforeAll(async () => { prisma = new PrismaClient({ datasources: { db: { url: DB_URL! } } }); });
  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    // Truncate the U1 tables to keep cases independent; reuse RESTART IDENTITY for cleanliness.
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE "RefreshToken", "EmailVerification", "Device", "User" RESTART IDENTITY CASCADE;`);
  });
  runStoreSuite(async () => new PrismaRelayStore(prisma));
});
```

This block **skips** when `DATABASE_URL` isn't set (CI / dev without scratch DB), runs when it is set.

- [ ] **Step 4: Verify**

Run:
- `pnpm --filter cadre-relay typecheck` — must now be clean.
- `DATABASE_URL=postgres://cadre:cadre@localhost:55432/cadre pnpm --filter cadre-relay test`

Both green. (When `DATABASE_URL` is set the suite runs ~2x more tests.)

- [ ] **Step 5: Commit**

```
git add packages/relay/src/store-prisma.ts packages/relay/src/store.test.ts
git commit -m "feat(relay): U1 Prisma store impls for accounts + DB-backed test pass"
```

---

### Task 5: Password hashing (`password.ts`)

**Files:**
- Create: `packages/relay/src/password.ts`
- Create: `packages/relay/src/password.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { hashPassword, verifyPassword } from "./password.js";

describe("password", () => {
  it("hashes and verifies a password (argon2id)", async () => {
    const hash = await hashPassword("hunter2-Long-enough");
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(hash, "hunter2-Long-enough")).toBe(true);
    expect(await verifyPassword(hash, "wrong")).toBe(false);
  });
  it("produces a fresh salt each call", async () => {
    const a = await hashPassword("samepass1");
    const b = await hashPassword("samepass1");
    expect(a).not.toBe(b);
    expect(await verifyPassword(a, "samepass1")).toBe(true);
    expect(await verifyPassword(b, "samepass1")).toBe(true);
  });
});
```

- [ ] **Step 2: Implement** `password.ts` using `@node-rs/argon2`:

```ts
import { hash, verify, Algorithm } from "@node-rs/argon2";

const COMMON_OPTIONS = { algorithm: Algorithm.Argon2id } as const;

export async function hashPassword(plain: string): Promise<string> {
  return await hash(plain, COMMON_OPTIONS);
}

export async function verifyPassword(passwordHash: string, plain: string): Promise<boolean> {
  try { return await verify(passwordHash, plain); } catch { return false; }
}
```

- [ ] **Step 3: Test + typecheck**

Run:
- `pnpm --filter cadre-relay test -- password`
- `pnpm --filter cadre-relay typecheck`

Both green.

- [ ] **Step 4: Commit**

```
git add packages/relay/src/password.ts packages/relay/src/password.test.ts
git commit -m "feat(relay): add argon2id password hashing"
```

---

### Task 6: Email transport (`email.ts`)

**Files:**
- Create: `packages/relay/src/email.ts`
- Create: `packages/relay/src/email.test.ts`

- [ ] **Step 1: Interface + console + smtp impls.**

```ts
import { createTransport, type Transporter } from "nodemailer";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailTransport {
  send(message: EmailMessage): Promise<void>;
}

export class ConsoleEmailTransport implements EmailTransport {
  constructor(private readonly log: (line: string) => void = (line) => console.log(line)) {}
  async send(message: EmailMessage): Promise<void> {
    this.log(`[email:console] to=${message.to} subject=${JSON.stringify(message.subject)} text=${JSON.stringify(message.text)}`);
  }
}

export interface SmtpConfig { url?: string; from: string; }

export class SmtpEmailTransport implements EmailTransport {
  private readonly transporter: Transporter;
  constructor(private readonly config: SmtpConfig, factory: (url?: string) => Transporter = (url) => createTransport(url)) {
    this.transporter = factory(config.url);
  }
  async send(message: EmailMessage): Promise<void> {
    await this.transporter.sendMail({
      from: this.config.from, to: message.to, subject: message.subject,
      text: message.text, ...(message.html ? { html: message.html } : {}),
    });
  }
}
```

- [ ] **Step 2: Tests** — Console transport logs the expected line; Smtp transport calls `sendMail` with the right envelope (inject a fake `Transporter`).

```ts
import { describe, it, expect, vi } from "vitest";
import { ConsoleEmailTransport, SmtpEmailTransport } from "./email.js";

describe("ConsoleEmailTransport", () => {
  it("logs envelope details", async () => {
    const log = vi.fn();
    await new ConsoleEmailTransport(log).send({ to: "a@b.co", subject: "Hi", text: "Hello" });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toMatch(/a@b\.co/);
    expect(log.mock.calls[0][0]).toMatch(/Hi/);
  });
});

describe("SmtpEmailTransport", () => {
  it("passes the envelope to nodemailer", async () => {
    const sendMail = vi.fn().mockResolvedValue(undefined);
    const fake = { sendMail } as any;
    const t = new SmtpEmailTransport({ url: "smtp://x", from: "me@b.co" }, () => fake);
    await t.send({ to: "a@b.co", subject: "Verify", text: "Click", html: "<a/>" });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: "me@b.co", to: "a@b.co", subject: "Verify", text: "Click", html: "<a/>",
    }));
  });
});
```

- [ ] **Step 3: Verify**

Run: `pnpm --filter cadre-relay test -- email`
Expected: PASS.

- [ ] **Step 4: Commit**

```
git add packages/relay/src/email.ts packages/relay/src/email.test.ts
git commit -m "feat(relay): add pluggable EmailTransport (console + smtp)"
```

---

### Task 7: `/auth/register` + `/auth/verify` routes

**Files:**
- Modify: `packages/relay/src/app.ts`
- Create: `packages/relay/src/auth.routes.test.ts`

- [ ] **Step 1: Extend `AppDeps`** with:

```ts
email: EmailTransport;
requireEmailVerification: boolean;
accessTokenTtlSeconds: number;
refreshTokenTtlSeconds: number;
webBaseUrl: string;
```

Update the type imports at the top of `app.ts` accordingly.

- [ ] **Step 2: Add `POST /auth/register`** behavior:

  1. zod-`safeParse` `RegisterRequest`; 400 on failure.
  2. Reject if email already exists: 409 `{ error: "email already registered" }`.
  3. Argon2id-hash the password.
  4. `createUserWithPassword({ email, passwordHash, displayName, publicKey: "user:" + randomUUID(), emailVerifiedAt: requireEmailVerification ? undefined : Date.now() })`. The `publicKey` placeholder satisfies the legacy NOT-NULL column until the U2 §8 migration retires it.
  5. If `requireEmailVerification`:
     - Generate a 32-byte random token (`randomBytes(32).toString("base64url")`). Hash with `node:crypto` `createHash("sha256")` → `tokenHash`. Persist `EmailVerification` with `expiresAt = now + 24h`.
     - Send the verification email via `deps.email.send({ to, subject: "Verify your email", text: \`${webBaseUrl}/auth/verify?token=${rawToken}\` })`. The token in the URL is the *raw* token; the stored hash is in the DB.
  6. Reply `{ userId, emailVerificationRequired: requireEmailVerification }`.

- [ ] **Step 3: Add `GET /auth/verify?token=…`** behavior:

  1. If no `token` query: 400.
  2. Hash the token, call `consumeEmailVerification`; null → 400 `{ error: "invalid or expired token" }`.
  3. Call `setUserEmailVerified(userId, Date.now())`.
  4. Reply 200 `{ ok: true }` (plain JSON; the web page in U4 renders a confirmation).

- [ ] **Step 4: Integration tests** — `auth.routes.test.ts` uses `buildApp(deps)` + `app.inject(...)` with `InMemoryRelayStore`:

```ts
it("registers, sends verification when required, and verifies", async () => {
  const log = vi.fn();
  const deps = makeDeps({ requireEmailVerification: true, email: new ConsoleEmailTransport(log) });
  const app = await buildApp(deps);
  const reg = await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
  expect(reg.statusCode).toBe(200);
  expect(reg.json()).toMatchObject({ emailVerificationRequired: true });
  // grab the token from the logged URL
  const url = log.mock.calls.find((c) => c[0].includes("/auth/verify?token="))[0];
  const token = new URL(url.split("text=")[1].replace(/^"|"$/g, "")).searchParams.get("token");
  const verify = await app.inject({ method: "GET", url: `/auth/verify?token=${token}` });
  expect(verify.statusCode).toBe(200);
});
it("registers and is immediately active when verification is disabled", async () => {
  const deps = makeDeps({ requireEmailVerification: false });
  const app = await buildApp(deps);
  const reg = await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
  expect(reg.statusCode).toBe(200);
  expect(reg.json()).toMatchObject({ emailVerificationRequired: false });
});
it("rejects duplicate email with 409", async () => { /* register twice with same email */ });
it("rejects malformed body with 400", async () => { /* missing fields */ });
```

`makeDeps()` is a local helper that constructs `AppDeps` with `InMemoryRelayStore`, `RelayAuth(new TextEncoder().encode("a".repeat(32)))`, a fresh `EventEmitter` for `shareEvents`, and the new fields filled with sensible defaults.

- [ ] **Step 5: Verify**

Run: `pnpm --filter cadre-relay test`
Expected: PASS for these routes (the rest already passes).

- [ ] **Step 6: Typecheck**

Run: `pnpm --filter cadre-relay typecheck` — clean.

- [ ] **Step 7: Commit**

```
git add packages/relay/src/app.ts packages/relay/src/auth.routes.test.ts
git commit -m "feat(relay): add /auth/register and /auth/verify"
```

---

### Task 8: `/auth/login` + `/auth/refresh` + `/auth/logout` routes

**Files:**
- Modify: `packages/relay/src/app.ts`
- Modify: `packages/relay/src/auth.routes.test.ts`

- [ ] **Step 1: `POST /auth/login` behavior:**

  1. zod-parse `LoginRequest`; 400 on failure.
  2. `findUserByEmail(email)` → uniform 401 on miss.
  3. `verifyPassword(user.passwordHash, password)` — `passwordHash` may be undefined for legacy key-only users; treat as 401.
  4. If `requireEmailVerification && !user.emailVerifiedAt` → 403 `{ error: "email not verified" }`.
  5. Issue access token via `deps.auth.issueToken({ kind: "user", id: user.id })`.
  6. Generate refresh token: 32 random bytes, base64url. Persist `createRefreshToken({ tokenHash: sha256(raw), userId: user.id, expiresAt: Date.now() + refreshTokenTtlSeconds*1000 })`.
  7. Reply `{ token, refreshToken: rawRefresh, userId: user.id, displayName: user.displayName }`.

- [ ] **Step 2: `POST /auth/refresh` behavior:**

  1. zod-parse `RefreshRequest`; 400 on failure.
  2. Hash the supplied refresh token; `findRefreshToken(tokenHash)`. Reject if null, revoked, or expired → 401.
  3. **Rotate**: revoke the old one (`revokeRefreshToken(oldHash, now)`), create a new one.
  4. Issue a fresh access token for `userId`.
  5. Reply `{ token, refreshToken: newRawRefresh }`.

- [ ] **Step 3: `POST /auth/logout` behavior:**

  1. zod-parse `LogoutRequest`. 400 on failure.
  2. `revokeRefreshToken(sha256(raw), now)` (idempotent; returns null if missing — still respond 200 to keep the surface uniform).
  3. Reply `{ ok: true }`.

- [ ] **Step 4: Tests** — append to `auth.routes.test.ts`:

```ts
it("logs in with password and refreshes", async () => {
  const app = await buildApp(makeDeps());
  await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
  const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "a@b.co", password: "longpass1" } });
  expect(login.statusCode).toBe(200);
  const { token, refreshToken } = login.json();
  expect(typeof token).toBe("string");
  // refresh rotates
  const refreshed = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });
  expect(refreshed.statusCode).toBe(200);
  expect(refreshed.json().refreshToken).not.toBe(refreshToken);
  // the old refresh token now fails (rotated)
  const replay = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });
  expect(replay.statusCode).toBe(401);
});
it("rejects login with wrong password", async () => { /* 401 */ });
it("blocks login when verification required and unverified", async () => { /* 403 */ });
it("logout revokes the refresh token", async () => { /* refresh fails after logout */ });
```

- [ ] **Step 5: Verify**

Run:
- `pnpm --filter cadre-relay test`
- `pnpm --filter cadre-relay typecheck`

Both green.

- [ ] **Step 6: Commit**

```
git add packages/relay/src/app.ts packages/relay/src/auth.routes.test.ts
git commit -m "feat(relay): add /auth/login, /auth/refresh, /auth/logout"
```

---

### Task 9: `/auth/devices` routes

**Files:**
- Modify: `packages/relay/src/app.ts`
- Modify: `packages/relay/src/auth.routes.test.ts`

- [ ] **Step 1: `POST /auth/devices` behavior:**

  1. Read bearer principal; require `kind === "user"`; 401 otherwise.
  2. zod-parse `DeviceRegisterRequest`.
  3. If a device with that publicKey already exists for the user, return the existing one (idempotent). Otherwise `createDevice(...)`.
  4. Reply with a `DeviceInfo` JSON.

- [ ] **Step 2: `GET /auth/devices` behavior:**

  1. Bearer principal must be `kind === "user"`.
  2. Reply with `await listDevices(userId)` mapped to `DeviceInfo` (revoked devices included; client filters as needed).

- [ ] **Step 3: `DELETE /auth/devices/:id` behavior:**

  1. Bearer principal must own the device (the row's `userId` matches the principal). Uniform 401 otherwise (no enumeration).
  2. `revokeDevice(id, Date.now())`.
  3. Reply `{ ok: true }`.

- [ ] **Step 4: Tests** — append to `auth.routes.test.ts`. Pattern (drop the helper at the top of the file if missing):

```ts
async function loggedInToken(app: any, email = "a@b.co"): Promise<string> {
  await app.inject({ method: "POST", url: "/auth/register", payload: { email, password: "longpass1", displayName: "A" } });
  const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email, password: "longpass1" } });
  return login.json().token;
}

it("registers and lists devices", async () => {
  const app = await buildApp(makeDeps());
  const token = await loggedInToken(app);
  const reg = await app.inject({ method: "POST", url: "/auth/devices", headers: { authorization: `Bearer ${token}` }, payload: { publicKey: "pk-dev", kind: "desktop", name: "Lap" } });
  expect(reg.statusCode).toBe(200);
  expect(reg.json()).toMatchObject({ publicKey: "pk-dev", kind: "desktop" });
  const list = await app.inject({ method: "GET", url: "/auth/devices", headers: { authorization: `Bearer ${token}` } });
  expect(list.json()).toHaveLength(1);
});
it("re-registers the same publicKey idempotently", async () => { /* second POST returns the same deviceId */ });
it("revokes a device", async () => { /* DELETE → 200; list still shows it but revokedAt is set */ });
it("rejects unauthenticated requests with 401", async () => { /* no bearer */ });
```

- [ ] **Step 5: Verify + Commit**

Run:
- `pnpm --filter cadre-relay test`
- `pnpm --filter cadre-relay typecheck`

```
git add packages/relay/src/app.ts packages/relay/src/auth.routes.test.ts
git commit -m "feat(relay): add /auth/devices CRUD"
```

---

### Task 10: `server.ts` wiring

**Files:**
- Modify: `packages/relay/src/server.ts`

- [ ] **Step 1: Read the new env vars** (after the existing `PORT`/`JWT_SECRET` block):

```ts
const REQUIRE_EMAIL_VERIFICATION = process.env.REQUIRE_EMAIL_VERIFICATION === "true";
const ACCESS_TOKEN_TTL_SECONDS = Number(process.env.ACCESS_TOKEN_TTL ?? 3600);
const REFRESH_TOKEN_TTL_SECONDS = Number(process.env.REFRESH_TOKEN_TTL ?? 2_592_000);
const EMAIL_TRANSPORT = process.env.EMAIL_TRANSPORT ?? "console";
const EMAIL_FROM = process.env.EMAIL_FROM ?? "cadre-relay@localhost";
const WEB_BASE_URL = process.env.WEB_BASE_URL ?? `http://localhost:${PORT}`;
```

- [ ] **Step 2: Construct the transport**:

```ts
import { ConsoleEmailTransport, SmtpEmailTransport, type EmailTransport } from "./email.js";
const email: EmailTransport = EMAIL_TRANSPORT === "smtp"
  ? new SmtpEmailTransport({ url: process.env.SMTP_URL, from: EMAIL_FROM })
  : new ConsoleEmailTransport();
```

- [ ] **Step 3: Update the `RelayAuth` construction** to honor `ACCESS_TOKEN_TTL_SECONDS`:

```ts
const auth = new RelayAuth(new TextEncoder().encode(JWT_SECRET), ACCESS_TOKEN_TTL_SECONDS);
```

- [ ] **Step 4: Pass new fields into `buildApp({ … })`:**

```ts
email,
requireEmailVerification: REQUIRE_EMAIL_VERIFICATION,
accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
refreshTokenTtlSeconds: REFRESH_TOKEN_TTL_SECONDS,
webBaseUrl: WEB_BASE_URL,
```

- [ ] **Step 5: Verify**

Run:
- `pnpm --filter cadre-relay typecheck`
- `pnpm --filter cadre-relay test`

Both green.

- [ ] **Step 6: Commit**

```
git add packages/relay/src/server.ts
git commit -m "feat(relay): wire EmailTransport + token TTLs through server bootstrap"
```

---

### Task 11: U1 close-out gate

- [ ] **Step 1: Workspace-wide typecheck**

Run: `pnpm -r typecheck`
Expected: clean.

- [ ] **Step 2: Full relay test pass (in-memory)** + **Prisma test pass (DB live)**

Run:
- `pnpm --filter cadre-relay test`
- `DATABASE_URL=postgres://cadre:cadre@localhost:55432/cadre pnpm --filter cadre-relay test`

Both green; the second runs the DB-backed pass of `runStoreSuite`.

- [ ] **Step 3: Cross-package green check** (most upstream packages don't depend on relay changes, but confirm):

Run: `pnpm --filter @cadre/protocol test && pnpm --filter cadred test && pnpm --filter cadre test && pnpm --filter @cadre/transport test && pnpm --filter @cadre/client test`
Expected: green.

- [ ] **Step 4: Two-stage Claude self-review against the spec.**
  1. **Spec compliance:** Re-read §3 (`User`/`Device`/`EmailVerification`/`RefreshToken`) and §4 (`/auth/register`/`/auth/verify`/`/auth/login`/`/auth/refresh`/`/auth/logout`/`/auth/devices`). Confirm field shapes, argon2id usage, refresh rotation, and the verification toggle behavior.
  2. **Code quality:** Walk the diff. Watch for: route handlers that hash in-line instead of via `password.ts`; missing 401-uniform behavior on the device endpoints; raw refresh tokens stored anywhere (only the hash must be persisted); `passwordHash` leaked in any response. Fix and add a new commit if you find issues.

- [ ] **Step 5: U1 done. Move on to U2.**
