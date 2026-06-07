# cadred Session Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the in-process `cadred` session core — a `SessionManager` that drives `@cadre/adapter` adapters, owns `sessionId`/`seq`/`ts`, and bridges `@cadre/protocol` `ClientCommand`s ⇄ `DaemonEvent`s.

**Architecture:** An injected `AdapterRegistry` resolves an `AgentAdapter` by id (per-vendor default). A `Session` wraps one `AgentSession`, assigning a monotonic `seq` and wrapping each `NormalizedEvent` into a protocol `session.event`. The `SessionManager` owns the session map, an `onEvent` subscription sink, and a uniform `handle(command)` entry. Injected id/clock seams make event wrapping deterministic in tests; the `FakeAdapter` from `@cadre/adapter` exercises everything offline.

**Tech Stack:** TypeScript, `@cadre/adapter` (workspace), `@cadre/protocol` (workspace), `@types/node`, tsup, Vitest, pnpm.

---

## File Structure

- `packages/daemon/package.json` (**modify** stub) — deps, scripts, exports.
- `packages/daemon/tsconfig.json`, `tsup.config.ts` (**create**).
- `src/registry.ts` — `AdapterRegistry`.
- `src/session.ts` — `Session` (seq/ts/sessionId wrapping over one `AgentSession`).
- `src/manager.ts` — `SessionManager` (handle, onEvent, lifecycle).
- `src/index.ts` — public exports.
- Tests co-located as `*.test.ts`.

> **Commit convention (CLAUDE.md):** Conventional Commits, scope `cadred`. **Never** add a `Co-Authored-By: Claude` or `🤖 Generated with` trailer. Work on branch `main` (approved). Use absolute Windows paths with backslashes for all file ops. Intra-package imports use the `.js` extension (ESM `Bundler` resolution), e.g. `from "./registry.js"`.

> **Shared test helper:** several tests await async pumping. Use this inline in each test file that needs it:
> ```ts
> const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
> ```

---

## Task 1: Package scaffold

**Files:**
- Modify: `packages/daemon/package.json`
- Create: `packages/daemon/tsconfig.json`
- Create: `packages/daemon/tsup.config.ts`
- Create: `packages/daemon/src/index.ts`
- Test: `packages/daemon/src/deps.test.ts`

- [ ] **Step 1: Replace `packages/daemon/package.json`**

```json
{
  "name": "cadred",
  "version": "0.0.0",
  "private": true,
  "description": "Per-machine daemon session core: drives @cadre/adapter and bridges @cadre/protocol commands and events. See DESIGN.md §4.1.",
  "license": "MIT",
  "type": "module",
  "main": "./dist/index.js",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "files": ["dist"],
  "scripts": {
    "build": "tsup",
    "test": "vitest run",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@cadre/adapter": "workspace:*",
    "@cadre/protocol": "workspace:*"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "tsup": "^8.0.0",
    "typescript": "^5.4.0",
    "vitest": "^1.6.0"
  }
}
```

- [ ] **Step 2: Create `packages/daemon/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist", "types": ["node"] },
  "include": ["src"]
}
```

- [ ] **Step 3: Create `packages/daemon/tsup.config.ts`**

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

- [ ] **Step 4: Create `packages/daemon/src/index.ts`**

```ts
// Public exports are added as modules land (see Task 6).
export {};
```

- [ ] **Step 5: Write the failing test** — `packages/daemon/src/deps.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import { decodeClientCommand } from "@cadre/protocol";

describe("daemon dependencies", () => {
  it("can import the sibling workspace packages", () => {
    expect(typeof FakeAdapter).toBe("function");
    expect(typeof decodeClientCommand).toBe("function");
  });
});
```

- [ ] **Step 6: Install dependencies**

Run (repo root): `pnpm install`
Expected: resolves; `@cadre/adapter` and `@cadre/protocol` linked via workspace.

- [ ] **Step 7: Run test, build, typecheck**

Run: `pnpm --filter cadred test && pnpm --filter cadred build && pnpm --filter cadred typecheck`
Expected: test PASS (1 test); `dist/index.js` + `dist/index.d.ts` emitted; typecheck exits 0.

> Note: `@cadre/adapter` and `@cadre/protocol` are consumed as built `dist`. If their `dist` is missing, run `pnpm -r build` once first.

- [ ] **Step 8: Commit**

```bash
git add packages/daemon pnpm-lock.yaml
git commit -m "build(cadred): scaffold session-core package"
```

---

## Task 2: AdapterRegistry

**Files:**
- Create: `packages/daemon/src/registry.ts`
- Test: `packages/daemon/src/registry.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/daemon/src/registry.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { AgentAdapter } from "@cadre/adapter";
import { AdapterRegistry } from "./registry.js";

// Minimal adapter with a chosen id, for testing resolution without a real vendor.
function stubAdapter(id: string): AgentAdapter {
  return {
    id,
    vendor: id.startsWith("codex") ? "codex" : "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      throw new Error("not used in registry tests");
    },
  };
}

describe("AdapterRegistry", () => {
  it("resolves a registered adapter by explicit id", () => {
    const fake = new FakeAdapter({ scripted: [] }); // id "fake", vendor "claude"
    const registry = new AdapterRegistry();
    registry.register(fake);
    expect(registry.resolve("claude", "fake")).toBe(fake);
  });

  it("falls back to the per-vendor default id", () => {
    const registry = new AdapterRegistry();
    const claude = stubAdapter("claude");
    const codexAppServer = stubAdapter("codex-app-server");
    registry.register(claude);
    registry.register(codexAppServer);
    expect(registry.resolve("claude")).toBe(claude);
    expect(registry.resolve("codex")).toBe(codexAppServer);
  });

  it("returns undefined when nothing resolves", () => {
    const registry = new AdapterRegistry();
    expect(registry.resolve("codex")).toBeUndefined();
    expect(registry.resolve("claude", "nope")).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test`
Expected: FAIL — cannot resolve `./registry.js`.

- [ ] **Step 3: Create `packages/daemon/src/registry.ts`**

```ts
import type { AgentAdapter } from "@cadre/adapter";
import type { Vendor } from "@cadre/protocol";

const DEFAULT_ADAPTER_BY_VENDOR: Record<Vendor, string> = {
  claude: "claude",
  codex: "codex-app-server",
};

export class AdapterRegistry {
  private readonly byId = new Map<string, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.byId.set(adapter.id, adapter);
  }

  resolve(vendor: Vendor, adapterId?: string): AgentAdapter | undefined {
    const id = adapterId ?? DEFAULT_ADAPTER_BY_VENDOR[vendor];
    return this.byId.get(id);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/registry.ts packages/daemon/src/registry.test.ts
git commit -m "feat(cadred): add adapter registry with per-vendor default"
```

---

## Task 3: Session wrapper

**Files:**
- Create: `packages/daemon/src/session.ts`
- Test: `packages/daemon/src/session.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/daemon/src/session.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "@cadre/adapter";
import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
import { Session } from "./session.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function fakeAgentSession() {
  const queue = new AsyncEventQueue<NormalizedEvent>();
  const sent: string[] = [];
  const decisions: string[] = [];
  let stopped = false;
  const agent: AgentSession = {
    events: queue,
    async send(text) { sent.push(text); },
    async respondPermission(requestId, decision) { decisions.push(`${requestId}:${decision}`); },
    async stop() { stopped = true; queue.close(); },
  };
  return { queue, sent, decisions, agent, isStopped: () => stopped };
}

describe("Session", () => {
  it("emits a spawned status first, then wraps adapter events with seq/ts", async () => {
    const { queue, agent } = fakeAgentSession();
    const out: DaemonEventMsg[] = [];
    const session = new Session("s-1", agent, (e) => out.push(e), () => "T0");
    session.begin();
    queue.push({ kind: "assistant_text", data: { text: "hi" } });
    queue.push({ kind: "status", data: { phase: "result" } });
    queue.close();
    await flush();

    expect(out).toEqual([
      { type: "session.event", sessionId: "s-1", seq: 0, ts: "T0", event: { kind: "status", data: { phase: "spawned" } } },
      { type: "session.event", sessionId: "s-1", seq: 1, ts: "T0", event: { kind: "assistant_text", data: { text: "hi" } } },
      { type: "session.event", sessionId: "s-1", seq: 2, ts: "T0", event: { kind: "status", data: { phase: "result" } } },
    ]);
  });

  it("delegates send, respondPermission, and stop to the agent session", async () => {
    const { agent, sent, decisions, isStopped } = fakeAgentSession();
    const session = new Session("s-2", agent, () => {}, () => "T");
    session.begin();
    await session.send("hello");
    await session.respondPermission("r-1", "allow", "once");
    await session.stop();
    expect(sent).toEqual(["hello"]);
    expect(decisions).toEqual(["r-1:allow"]);
    expect(isStopped()).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test`
Expected: FAIL — cannot resolve `./session.js`.

- [ ] **Step 3: Create `packages/daemon/src/session.ts`**

```ts
import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";

type Emit = (event: DaemonEventMsg) => void;

/** Wraps one AgentSession: owns sessionId + monotonic seq, builds protocol session.events. */
export class Session {
  private seq = 0;
  private pumping: Promise<void> | undefined;

  constructor(
    readonly sessionId: string,
    private readonly agent: AgentSession,
    private readonly emit: Emit,
    private readonly now: () => string,
  ) {}

  /** Emit the initial spawned status (seq 0), then start pumping adapter events. */
  begin(): void {
    this.emitEvent("status", { phase: "spawned" });
    this.pumping = this.pump();
  }

  private async pump(): Promise<void> {
    for await (const ev of this.agent.events) {
      this.emitEvent(ev.kind, ev.data);
    }
  }

  private emitEvent(kind: NormalizedEvent["kind"], data: unknown): void {
    this.emit({
      type: "session.event",
      sessionId: this.sessionId,
      seq: this.seq++,
      ts: this.now(),
      event: { kind, data },
    });
  }

  send(text: string): Promise<void> {
    return this.agent.send(text);
  }

  respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    scope: "once" | "session",
  ): Promise<void> {
    return this.agent.respondPermission(requestId, decision, scope);
  }

  async stop(): Promise<void> {
    await this.agent.stop();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/session.ts packages/daemon/src/session.test.ts
git commit -m "feat(cadred): add session wrapper with seq/ts event wrapping"
```

---

## Task 4: SessionManager — spawn + onEvent

**Files:**
- Create: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.spawn.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/daemon/src/manager.spawn.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function seqIds(ids: string[]) {
  let i = 0;
  return () => ids[i++] ?? `extra-${i}`;
}

describe("SessionManager spawn", () => {
  it("spawns via the resolved adapter and emits spawned + wrapped events", async () => {
    const fake = new FakeAdapter({ scripted: [{ kind: "assistant_text", data: { text: "hi" } }] });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
    mgr.onEvent((e) => out.push(e));

    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    await flush();

    expect(out).toEqual([
      { type: "session.event", sessionId: "s-1", seq: 0, ts: "T", event: { kind: "status", data: { phase: "spawned" } } },
      { type: "session.event", sessionId: "s-1", seq: 1, ts: "T", event: { kind: "assistant_text", data: { text: "hi" } } },
    ]);
    expect(mgr.listSessions()).toEqual(["s-1"]);
  });

  it("emits an error event when no adapter resolves", async () => {
    const registry = new AdapterRegistry();
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["err-1"]), now: () => "T" });
    mgr.onEvent((e) => out.push(e));

    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/x", args: {} });
    await flush();

    expect(out).toEqual([
      { type: "session.event", sessionId: "err-1", seq: 0, ts: "T", event: { kind: "error", data: { message: "no adapter for vendor codex (id codex-app-server)" } } },
    ]);
    expect(mgr.listSessions()).toEqual([]);
  });

  it("stops delivering after unsubscribe", async () => {
    const fake = new FakeAdapter({ scripted: [] });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
    const unsubscribe = mgr.onEvent((e) => out.push(e));
    unsubscribe();
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    await flush();
    expect(out).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test`
Expected: FAIL — cannot resolve `./manager.js`.

- [ ] **Step 3: Create `packages/daemon/src/manager.ts`**

```ts
import { randomUUID } from "node:crypto";
import type { AgentAdapter } from "@cadre/adapter";
import type { ClientCommandMsg, DaemonEventMsg, Vendor } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { Session } from "./session.js";

export type DaemonEventHandler = (event: DaemonEventMsg) => void;

export interface SessionManagerDeps {
  registry: AdapterRegistry;
  newId?: () => string;
  now?: () => string;
}

export class SessionManager {
  private readonly registry: AdapterRegistry;
  private readonly newId: () => string;
  private readonly now: () => string;
  private readonly sessions = new Map<string, Session>();
  private readonly handlers = new Set<DaemonEventHandler>();

  constructor(deps: SessionManagerDeps) {
    this.registry = deps.registry;
    this.newId = deps.newId ?? (() => randomUUID());
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  onEvent(handler: DaemonEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  handle(command: ClientCommandMsg): void {
    switch (command.type) {
      case "session.spawn":
        this.spawn(command);
        return;
      case "session.input":
        this.input(command);
        return;
      case "permission.decision":
        this.decision(command);
        return;
    }
  }

  listSessions(): string[] {
    return [...this.sessions.keys()];
  }

  private emit(event: DaemonEventMsg): void {
    for (const handler of this.handlers) handler(event);
  }

  private emitError(sessionId: string, message: string): void {
    this.emit({
      type: "session.event",
      sessionId,
      seq: 0,
      ts: this.now(),
      event: { kind: "error", data: { message } },
    });
  }

  private spawn(command: Extract<ClientCommandMsg, { type: "session.spawn" }>): void {
    const adapterId = typeof command.args.adapterId === "string" ? command.args.adapterId : undefined;
    const adapter = this.registry.resolve(command.vendor, adapterId);
    if (!adapter) {
      const resolvedId = adapterId ?? defaultIdHint(command.vendor);
      this.emitError(this.newId(), `no adapter for vendor ${command.vendor} (id ${resolvedId})`);
      return;
    }
    const sessionId = this.newId();
    void this.startSession(sessionId, adapter, command);
  }

  private async startSession(
    sessionId: string,
    adapter: AgentAdapter,
    command: Extract<ClientCommandMsg, { type: "session.spawn" }>,
  ): Promise<void> {
    try {
      const agentSession = await adapter.start({ cwd: command.cwd, args: command.args });
      const session = new Session(sessionId, agentSession, (e) => this.emit(e), this.now);
      this.sessions.set(sessionId, session);
      session.begin();
    } catch (err) {
      this.emitError(sessionId, err instanceof Error ? err.message : String(err));
    }
  }

  private input(command: Extract<ClientCommandMsg, { type: "session.input" }>): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    void session.send(command.text);
  }

  private decision(command: Extract<ClientCommandMsg, { type: "permission.decision" }>): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    void session.respondPermission(command.requestId, command.decision, command.scope);
  }
}

function defaultIdHint(vendor: Vendor): string {
  return vendor === "claude" ? "claude" : "codex-app-server";
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.spawn.test.ts
git commit -m "feat(cadred): add session manager spawn and event subscription"
```

---

## Task 5: SessionManager — input & permission routing

**Files:**
- Test: `packages/daemon/src/manager.routing.test.ts`

(The implementation already exists from Task 4; this task adds the routing tests that lock in the behavior. If a test fails, fix `manager.ts` accordingly.)

- [ ] **Step 1: Write the test** — `packages/daemon/src/manager.routing.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

async function spawnOne() {
  const fake = new FakeAdapter({ scripted: [] });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  let id = 0;
  const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
  await flush();
  return { fake, mgr, out };
}

describe("SessionManager routing", () => {
  it("routes session.input to the adapter session", async () => {
    const { fake, mgr } = await spawnOne();
    mgr.handle({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hello", clientMsgId: "c-1" });
    await flush();
    expect(fake.sent).toEqual(["hello"]);
  });

  it("routes permission.decision to the adapter session", async () => {
    const { fake, mgr } = await spawnOne();
    mgr.handle({ type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" });
    await flush();
    expect(fake.decisions).toEqual([{ requestId: "r-1", decision: "allow", scope: "once" }]);
  });

  it("emits an error event for input to an unknown session", async () => {
    const { mgr, out } = await spawnOne();
    out.length = 0; // drop the spawned status
    mgr.handle({ type: "session.input", sessionId: "ghost", userId: "u-1", text: "hi", clientMsgId: "c-2" });
    await flush();
    expect(out).toEqual([
      { type: "session.event", sessionId: "ghost", seq: 0, ts: "T", event: { kind: "error", data: { message: "unknown session ghost" } } },
    ]);
  });

  it("keeps independent seq counters across two sessions", async () => {
    const fakeA = new FakeAdapter({ scripted: [{ kind: "assistant_text", data: { text: "a" } }] });
    const registry = new AdapterRegistry();
    registry.register(fakeA);
    const bySession: Record<string, number[]> = {};
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
    mgr.onEvent((e) => {
      (bySession[e.sessionId] ??= []).push(e.seq);
    });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    await flush();
    expect(bySession["s-1"]).toEqual([0, 1]);
    expect(bySession["s-2"]).toEqual([0, 1]);
  });
});
```

- [ ] **Step 2: Run the test**

Run: `pnpm --filter cadred test`
Expected: PASS (the routing logic from Task 4 satisfies these). If any fail, fix `manager.ts` and re-run.

- [ ] **Step 3: Commit**

```bash
git add packages/daemon/src/manager.routing.test.ts
git commit -m "test(cadred): cover input and permission routing"
```

---

## Task 6: Lifecycle (stop) + public exports + full verification

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Modify: `packages/daemon/src/index.ts`
- Test: `packages/daemon/src/manager.lifecycle.test.ts`
- Test: `packages/daemon/src/index.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/daemon/src/manager.lifecycle.test.ts`

```ts
import { describe, it, expect } from "vitest";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "@cadre/adapter";
import { AsyncEventQueue } from "@cadre/adapter";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

// Adapter whose sessions record stop() calls.
function stopTrackingAdapter() {
  const stops: string[] = [];
  let n = 0;
  const adapter: AgentAdapter = {
    id: "stoppy",
    vendor: "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      const label = `sess-${++n}`;
      const queue = new AsyncEventQueue<NormalizedEvent>();
      const session: AgentSession = {
        events: queue,
        async send() {},
        async respondPermission() {},
        async stop() { stops.push(label); queue.close(); },
      };
      return session;
    },
  };
  return { adapter, stops };
}

describe("SessionManager lifecycle", () => {
  it("stop() tears down a session and removes it", async () => {
    const { adapter, stops } = stopTrackingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } });
    await flush();
    await mgr.stop("s-1");
    expect(stops).toEqual(["sess-1"]);
    expect(mgr.listSessions()).toEqual([]);
  });

  it("stopAll() tears down every session", async () => {
    const { adapter, stops } = stopTrackingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stoppy" } });
    await flush();
    await mgr.stopAll();
    expect(stops.sort()).toEqual(["sess-1", "sess-2"]);
    expect(mgr.listSessions()).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test`
Expected: FAIL — `mgr.stop`/`mgr.stopAll` are not functions.

- [ ] **Step 3: Add `stop`/`stopAll` to `packages/daemon/src/manager.ts`**

Add these two methods to the `SessionManager` class (place them right after `listSessions()`):

```ts
  async stop(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    await session.stop();
  }

  async stopAll(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(all.map((session) => session.stop()));
  }
```

- [ ] **Step 4: Replace `packages/daemon/src/index.ts`**

```ts
export { AdapterRegistry } from "./registry.js";
export { Session } from "./session.js";
export { SessionManager } from "./manager.js";
export type { DaemonEventHandler, SessionManagerDeps } from "./manager.js";
```

- [ ] **Step 5: Write the public API test** — `packages/daemon/src/index.test.ts`

```ts
import { describe, it, expect } from "vitest";
import * as cadred from "./index.js";

describe("public API", () => {
  it("exports the registry, session, and manager", () => {
    expect(cadred.AdapterRegistry).toBeTypeOf("function");
    expect(cadred.Session).toBeTypeOf("function");
    expect(cadred.SessionManager).toBeTypeOf("function");
  });
});
```

- [ ] **Step 6: Run the full suite**

Run: `pnpm --filter cadred test`
Expected: PASS (deps, registry, session, manager.spawn, manager.routing, manager.lifecycle, index).

- [ ] **Step 7: Verify build and typecheck**

Run: `pnpm --filter cadred build && pnpm --filter cadred typecheck`
Expected: `dist/index.js` + `dist/index.d.ts` emitted; typecheck exits 0.

- [ ] **Step 8: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/index.ts packages/daemon/src/manager.lifecycle.test.ts packages/daemon/src/index.test.ts
git commit -m "feat(cadred): add session teardown and public exports"
```

---

## Self-Review

**Spec coverage:**
- In-process `SessionManager`, no transport → Tasks 4–6. ✓
- `AdapterRegistry` keyed by id with per-vendor default (`claude`→claude, `codex`→codex-app-server) → Task 2. ✓
- `Session` wraps `AgentSession`, owns `sessionId` + monotonic `seq` from 0, builds protocol `session.event` with injected `ts` → Task 3. ✓
- cadred owns `seq`/`sessionId`/`ts`; adapter emits inner `{kind,data}` → Task 3 wrapping. ✓
- `onEvent(handler)` subscribe + unsubscribe → Task 4. ✓
- `handle(command)` dispatch: spawn (emit spawned status so id reaches client), input, permission.decision → Tasks 4–5. ✓
- Unknown/closed session → `error` event; failed adapter resolution → `error` event with minted id → Tasks 4–5. ✓
- Determinism seams: injected `newId`/`now` (default `randomUUID`/ISO) → Task 4. ✓
- `listSessions`/`stop`/`stopAll` tear down adapter sessions → Task 6. ✓
- Testing with `FakeAdapter`, deterministic clock/id, independent seq, teardown → Tasks 2–6. ✓
- Package layout (registry/session/manager/index) + tooling (tsup/vitest/tsconfig.base/@types/node) → Task 1. ✓

**Placeholder scan:** No TBD/TODO; every code/command step is concrete. The error message text is fixed and asserted verbatim in tests (`no adapter for vendor codex (id codex-app-server)`, `unknown session <id>`).

**Type consistency:** `AdapterRegistry.resolve`, `Session(sessionId, agent, emit, now)` + `begin()`, `SessionManager({registry,newId?,now?})` with `onEvent`/`handle`/`listSessions`/`stop`/`stopAll`, and the `DaemonEventMsg`/`ClientCommandMsg`/`Vendor` protocol types are used consistently across tasks and the final `index.ts`. `error` events use `seq: 0` (standalone notifications) — documented and asserted. The spawned status and adapter events share the session's `seq` counter (0 = spawned, 1+ = events), asserted in Tasks 3–4.

**Known minor (flagged, not a placeholder):** `error` events emitted for unresolved-adapter/unknown-session use `seq: 0` and (for spawn failure) a freshly minted `sessionId` that maps to no live session. This matches the spec's "emit an error event" decision; richer error correlation is a transport/protocol concern, deferred.
