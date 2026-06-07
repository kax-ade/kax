# @cadre/protocol Package Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the first cut of `@cadre/protocol` — a Zod schema-first, vendor-agnostic message schema (a minimal vertical slice of DESIGN.md §8) with tsup/Vitest tooling.

**Architecture:** Each message is a Zod schema; TS types are inferred via `z.infer` (single source of truth). Two discriminated unions keyed on `type` — `ClientCommand` (client→daemon) and `DaemonEvent` (daemon→client). Inbound payloads are validated at the boundary with `safeParse` (zero-trust, DESIGN.md §10).

**Tech Stack:** TypeScript, Zod 3 (pinned for API certainty), tsup (ESM + `.d.ts`), Vitest, pnpm workspace.

---

## File Structure

- `tsconfig.base.json` (root, **create**) — shared compiler options for all packages.
- `packages/protocol/package.json` (**modify**) — add deps, scripts, exports.
- `packages/protocol/tsconfig.json` (**create**) — extends the root base.
- `packages/protocol/tsup.config.ts` (**create**) — build config.
- `packages/protocol/src/version.ts` (**create**) — `PROTOCOL_VERSION`.
- `packages/protocol/src/primitives.ts` (**create**) — shared scalars + `Vendor`.
- `packages/protocol/src/commands.ts` (**create**) — client→daemon messages + `ClientCommand`.
- `packages/protocol/src/events.ts` (**create**) — daemon→client messages + `DaemonEvent`.
- `packages/protocol/src/envelope.ts` (**create**) — `decodeClientCommand` / `decodeDaemonEvent`.
- `packages/protocol/src/index.ts` (**create**) — public exports.
- Tests co-located as `packages/protocol/src/*.test.ts`.

> **Commit convention (CLAUDE.md):** Conventional Commits, scope `protocol`. **Never** add a `Co-Authored-By: Claude` or `🤖 Generated with` trailer.

---

## Task 1: Package tooling + pipeline smoke test

**Files:**
- Create: `tsconfig.base.json`
- Modify: `packages/protocol/package.json`
- Create: `packages/protocol/tsconfig.json`
- Create: `packages/protocol/tsup.config.ts`
- Create: `packages/protocol/src/version.ts`
- Create: `packages/protocol/src/index.ts`
- Test: `packages/protocol/src/version.test.ts`

- [ ] **Step 1: Create the root shared tsconfig**

`tsconfig.base.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2022"],
    "strict": true,
    "declaration": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "verbatimModuleSyntax": true
  }
}
```

- [ ] **Step 2: Replace `packages/protocol/package.json`**

```json
{
  "name": "@cadre/protocol",
  "version": "0.0.0",
  "private": true,
  "description": "Shared vendor-agnostic event/command schema (Zod schemas + inferred types) consumed by the daemon, relay, and clients. See DESIGN.md §8.",
  "license": "MIT",
  "type": "module",
  "main": "./dist/index.js",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    }
  },
  "files": ["dist"],
  "scripts": {
    "build": "tsup",
    "test": "vitest run",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "zod": "^3.23.8"
  },
  "devDependencies": {
    "tsup": "^8.0.0",
    "typescript": "^5.4.0",
    "vitest": "^1.6.0"
  }
}
```

- [ ] **Step 3: Create `packages/protocol/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": "src",
    "outDir": "dist"
  },
  "include": ["src"]
}
```

- [ ] **Step 4: Create `packages/protocol/tsup.config.ts`**

```ts
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
});
```

- [ ] **Step 5: Create `packages/protocol/src/version.ts`**

```ts
export const PROTOCOL_VERSION = "0.1.0";
```

- [ ] **Step 6: Create `packages/protocol/src/index.ts`**

```ts
export { PROTOCOL_VERSION } from "./version.js";
```

- [ ] **Step 7: Write the failing test** — `packages/protocol/src/version.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { PROTOCOL_VERSION } from "./version.js";

describe("PROTOCOL_VERSION", () => {
  it("is a semver-shaped string", () => {
    expect(PROTOCOL_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
```

- [ ] **Step 8: Install dependencies**

Run (from repo root): `pnpm install`
Expected: resolves and links `@cadre/protocol` with zod/tsup/vitest/typescript.

- [ ] **Step 9: Run the test**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS (1 test).

- [ ] **Step 10: Verify build and typecheck**

Run: `pnpm --filter @cadre/protocol build && pnpm --filter @cadre/protocol typecheck`
Expected: `dist/index.js` + `dist/index.d.ts` emitted; typecheck exits 0.

- [ ] **Step 11: Commit**

```bash
git add tsconfig.base.json packages/protocol pnpm-lock.yaml
git commit -m "build(protocol): set up tsup/vitest tooling and version module"
```

---

## Task 2: Primitives and the Vendor enum

**Files:**
- Create: `packages/protocol/src/primitives.ts`
- Test: `packages/protocol/src/primitives.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/protocol/src/primitives.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { Vendor, SessionId, Timestamp } from "./primitives.js";

describe("Vendor", () => {
  it("accepts claude and codex", () => {
    expect(Vendor.parse("claude")).toBe("claude");
    expect(Vendor.parse("codex")).toBe("codex");
  });

  it("rejects unknown vendors", () => {
    expect(Vendor.safeParse("gemini").success).toBe(false);
  });
});

describe("SessionId", () => {
  it("rejects empty strings", () => {
    expect(SessionId.safeParse("").success).toBe(false);
    expect(SessionId.safeParse("s-1").success).toBe(true);
  });
});

describe("Timestamp", () => {
  it("accepts ISO 8601 and rejects junk", () => {
    expect(Timestamp.safeParse("2026-06-07T10:00:00Z").success).toBe(true);
    expect(Timestamp.safeParse("not-a-date").success).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — cannot resolve `./primitives.js`.

- [ ] **Step 3: Create `packages/protocol/src/primitives.ts`**

```ts
import { z } from "zod";

export const Vendor = z.enum(["claude", "codex"]);
export type Vendor = z.infer<typeof Vendor>;

export const SessionId = z.string().min(1);
export const UserId = z.string().min(1);
export const MachineId = z.string().min(1);
export const RequestId = z.string().min(1);
export const ClientMsgId = z.string().min(1);

export const Timestamp = z.string().datetime({ offset: true });
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/primitives.ts packages/protocol/src/primitives.test.ts
git commit -m "feat(protocol): add shared primitives and vendor enum"
```

---

## Task 3: Client→daemon commands and the ClientCommand union

**Files:**
- Create: `packages/protocol/src/commands.ts`
- Test: `packages/protocol/src/commands.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/protocol/src/commands.test.ts`

```ts
import { describe, it, expect } from "vitest";
import {
  SessionSpawn,
  SessionInput,
  PermissionDecision,
  ClientCommand,
} from "./commands.js";

describe("SessionSpawn", () => {
  it("parses a valid spawn command", () => {
    const msg = {
      type: "session.spawn",
      machineId: "m-1",
      vendor: "claude",
      cwd: "/repo",
      args: { model: "opus" },
    };
    expect(SessionSpawn.parse(msg)).toEqual(msg);
  });

  it("rejects an unknown vendor", () => {
    const r = SessionSpawn.safeParse({
      type: "session.spawn",
      machineId: "m-1",
      vendor: "gemini",
      cwd: "/repo",
    });
    expect(r.success).toBe(false);
  });
});

describe("SessionInput", () => {
  it("requires clientMsgId", () => {
    const r = SessionInput.safeParse({
      type: "session.input",
      sessionId: "s-1",
      userId: "u-1",
      text: "hi",
    });
    expect(r.success).toBe(false);
  });
});

describe("PermissionDecision", () => {
  it("constrains decision and scope", () => {
    const r = PermissionDecision.safeParse({
      type: "permission.decision",
      sessionId: "s-1",
      requestId: "r-1",
      userId: "u-1",
      decision: "maybe",
      scope: "once",
    });
    expect(r.success).toBe(false);
  });
});

describe("ClientCommand", () => {
  it("discriminates by type", () => {
    const parsed = ClientCommand.parse({
      type: "session.input",
      sessionId: "s-1",
      userId: "u-1",
      text: "hi",
      clientMsgId: "c-1",
    });
    expect(parsed.type).toBe("session.input");
  });

  it("rejects an unknown type", () => {
    expect(ClientCommand.safeParse({ type: "nope" }).success).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — cannot resolve `./commands.js`.

- [ ] **Step 3: Create `packages/protocol/src/commands.ts`**

```ts
import { z } from "zod";
import {
  Vendor,
  SessionId,
  UserId,
  MachineId,
  RequestId,
  ClientMsgId,
} from "./primitives.js";

export const SessionSpawn = z.object({
  type: z.literal("session.spawn"),
  machineId: MachineId,
  vendor: Vendor,
  cwd: z.string().min(1),
  args: z.record(z.unknown()).default({}),
});
export type SessionSpawnMsg = z.infer<typeof SessionSpawn>;

export const SessionInput = z.object({
  type: z.literal("session.input"),
  sessionId: SessionId,
  userId: UserId,
  text: z.string(),
  clientMsgId: ClientMsgId,
});
export type SessionInputMsg = z.infer<typeof SessionInput>;

export const PermissionDecision = z.object({
  type: z.literal("permission.decision"),
  sessionId: SessionId,
  requestId: RequestId,
  userId: UserId,
  decision: z.enum(["allow", "deny"]),
  scope: z.enum(["once", "session"]),
});
export type PermissionDecisionMsg = z.infer<typeof PermissionDecision>;

export const ClientCommand = z.discriminatedUnion("type", [
  SessionSpawn,
  SessionInput,
  PermissionDecision,
]);
export type ClientCommandMsg = z.infer<typeof ClientCommand>;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/commands.ts packages/protocol/src/commands.test.ts
git commit -m "feat(protocol): add client command schemas and union"
```

---

## Task 4: Daemon→client events and the DaemonEvent union

**Files:**
- Create: `packages/protocol/src/events.ts`
- Test: `packages/protocol/src/events.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/protocol/src/events.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { SessionEvent, EventKind, DaemonEvent } from "./events.js";

describe("EventKind", () => {
  it("accepts known kinds and rejects others", () => {
    expect(EventKind.safeParse("assistant_text").success).toBe(true);
    expect(EventKind.safeParse("explosion").success).toBe(false);
  });
});

describe("SessionEvent", () => {
  it("parses a valid event with opaque data", () => {
    const msg = {
      type: "session.event",
      sessionId: "s-1",
      seq: 42,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "assistant_text", data: { text: "hello" } },
    };
    expect(SessionEvent.parse(msg)).toEqual(msg);
  });

  it("rejects a negative seq", () => {
    const r = SessionEvent.safeParse({
      type: "session.event",
      sessionId: "s-1",
      seq: -1,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "status", data: null },
    });
    expect(r.success).toBe(false);
  });
});

describe("DaemonEvent", () => {
  it("discriminates session.event by type", () => {
    const parsed = DaemonEvent.parse({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "status", data: {} },
    });
    expect(parsed.type).toBe("session.event");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — cannot resolve `./events.js`.

- [ ] **Step 3: Create `packages/protocol/src/events.ts`**

```ts
import { z } from "zod";
import { SessionId, Timestamp } from "./primitives.js";

export const EventKind = z.enum([
  "assistant_text",
  "tool_call",
  "tool_result",
  "permission_request",
  "status",
  "error",
  "transcript_line",
]);
export type EventKind = z.infer<typeof EventKind>;

export const SessionEvent = z.object({
  type: z.literal("session.event"),
  sessionId: SessionId,
  seq: z.number().int().nonnegative(),
  ts: Timestamp,
  event: z.object({
    kind: EventKind,
    data: z.unknown(),
  }),
});
export type SessionEventMsg = z.infer<typeof SessionEvent>;

export const DaemonEvent = z.discriminatedUnion("type", [SessionEvent]);
export type DaemonEventMsg = z.infer<typeof DaemonEvent>;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/events.ts packages/protocol/src/events.test.ts
git commit -m "feat(protocol): add session event schema and daemon event union"
```

---

## Task 5: Boundary decode helpers

**Files:**
- Create: `packages/protocol/src/envelope.ts`
- Test: `packages/protocol/src/envelope.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/protocol/src/envelope.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { decodeClientCommand, decodeDaemonEvent } from "./envelope.js";

describe("decodeClientCommand", () => {
  it("returns success for a valid command", () => {
    const r = decodeClientCommand({
      type: "session.input",
      sessionId: "s-1",
      userId: "u-1",
      text: "hi",
      clientMsgId: "c-1",
    });
    expect(r.success).toBe(true);
  });

  it("returns a failure result (does not throw) for junk", () => {
    const r = decodeClientCommand({ type: "bogus" });
    expect(r.success).toBe(false);
  });
});

describe("decodeDaemonEvent", () => {
  it("returns success for a valid event", () => {
    const r = decodeDaemonEvent({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "status", data: {} },
    });
    expect(r.success).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — cannot resolve `./envelope.js`.

- [ ] **Step 3: Create `packages/protocol/src/envelope.ts`**

```ts
import { ClientCommand } from "./commands.js";
import { DaemonEvent } from "./events.js";

export const decodeClientCommand = (raw: unknown) =>
  ClientCommand.safeParse(raw);

export const decodeDaemonEvent = (raw: unknown) =>
  DaemonEvent.safeParse(raw);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/envelope.ts packages/protocol/src/envelope.test.ts
git commit -m "feat(protocol): add boundary decode helpers"
```

---

## Task 6: Public exports + full verification

**Files:**
- Modify: `packages/protocol/src/index.ts`
- Test: `packages/protocol/src/index.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/protocol/src/index.test.ts`

```ts
import { describe, it, expect } from "vitest";
import * as protocol from "./index.js";

describe("public API", () => {
  it("exports schemas, decoders, and the version", () => {
    expect(protocol.PROTOCOL_VERSION).toBeTypeOf("string");
    expect(protocol.ClientCommand).toBeDefined();
    expect(protocol.DaemonEvent).toBeDefined();
    expect(protocol.decodeClientCommand).toBeTypeOf("function");
    expect(protocol.decodeDaemonEvent).toBeTypeOf("function");
    expect(protocol.SessionSpawn).toBeDefined();
    expect(protocol.SessionEvent).toBeDefined();
    expect(protocol.Vendor).toBeDefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — most names are `undefined` (index only re-exports the version so far).

- [ ] **Step 3: Replace `packages/protocol/src/index.ts`**

```ts
export { PROTOCOL_VERSION } from "./version.js";
export * from "./primitives.js";
export * from "./commands.js";
export * from "./events.js";
export * from "./envelope.js";
```

- [ ] **Step 4: Run the full test suite**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS (all suites: version, primitives, commands, events, envelope, index).

- [ ] **Step 5: Verify build and typecheck**

Run: `pnpm --filter @cadre/protocol build && pnpm --filter @cadre/protocol typecheck`
Expected: `dist/index.js` + `dist/index.d.ts` emitted; typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/src/index.ts packages/protocol/src/index.test.ts
git commit -m "feat(protocol): export public api surface"
```

---

## Self-Review

**Spec coverage:**
- Zod schema-first + inferred types → Tasks 2–4 (every schema uses `z.infer`). ✓
- Boundary `safeParse` validation (zero-trust) → Task 5 `decode*` helpers, tested for no-throw. ✓
- Minimal slice (`session.spawn`, `session.input`, `permission.decision`, `session.event`) → Tasks 3–4. ✓
- `event.data` stays `z.unknown()` → Task 4. ✓
- `seq` + `clientMsgId` carried → Tasks 3 (`ClientMsgId`) and 4 (`seq`). ✓
- Public API (`PROTOCOL_VERSION`, union schemas/types, decoders) → Tasks 1 & 6. ✓
- Package layout (primitives/commands/events/envelope/version/index) → all tasks. ✓
- Tooling: tsup ESM + d.ts, Vitest, root `tsconfig.base.json`, zod dep → Task 1. ✓
- Deferred: `presence`, `turn.*`, per-vendor `data` shapes → not implemented, matching spec "Out of scope". ✓

**Placeholder scan:** No TBD/TODO; every code and command step is concrete. ✓

**Type consistency:** Names are stable across tasks — `Vendor`, `SessionId`/`UserId`/`MachineId`/`RequestId`/`ClientMsgId`, `Timestamp` (primitives) reused in commands/events; `ClientCommand`/`DaemonEvent` unions; `decodeClientCommand`/`decodeDaemonEvent`; `EventKind`. Inferred-type suffix `*Msg` used consistently. Imports use `.js` extensions throughout (matches `Bundler`/ESM resolution). ✓
