# @cadre/adapter Package Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `@cadre/adapter` — three agent adapters (Claude via `@anthropic-ai/claude-agent-sdk`, Codex via `@openai/codex-sdk`, Codex via the raw `codex app-server` JSON-RPC protocol) behind one shared interface, each normalizing its vendor stream into `@cadre/protocol` events.

**Architecture:** Each adapter splits into a **pure `normalize()`** (raw vendor message → `NormalizedEvent[]`, zero I/O, fixture-tested in CI) and a **thin live wrapper** that pipes the real stream through `normalize` into a shared `AsyncEventQueue`. Wrappers take **injectable dependencies** (the SDK `query` fn, a `Codex` factory, a child-process `spawn`) so their logic is unit-testable with fakes; real vendors are exercised only by opt-in live tests. Approvals are produced in the wrapper (Claude `canUseTool`, app-server approval requests), not in `normalize`.

**Tech Stack:** TypeScript, `@cadre/protocol` (workspace), `@anthropic-ai/claude-agent-sdk` ^0.3.168, `@openai/codex-sdk` ^0.137.0, `codex` CLI 0.133.0 (app-server), tsup, Vitest, pnpm.

---

## Normalized data shapes (the contract `normalize` produces)

`NormalizedEvent` is `{ kind: EventKind; data: unknown }`. Every adapter produces these `data` shapes per `kind` (documented, not type-enforced at the boundary):

- `assistant_text` → `{ text: string }`
- `tool_call` → `{ toolCallId: string; name: string; input: unknown }`
- `tool_result` → `{ toolCallId: string; output: string; isError: boolean }`
- `permission_request` → `{ requestId: string; tool: string; input: unknown }`
- `status` → `{ phase: string; detail?: unknown }`
- `error` → `{ message: string }`

> **Refinement vs spec:** `normalize` returns `NormalizedEvent[]` (empty = dropped), not `NormalizedEvent | null`, because one vendor message (e.g. a Claude assistant message with a text block + two `tool_use` blocks) maps to multiple events.

## File Structure

- `packages/adapter/package.json` (**modify** stub) — deps, scripts, exports.
- `packages/adapter/tsconfig.json`, `tsup.config.ts` (**create**).
- `src/types.ts` — `AgentAdapter`, `AgentSession`, `AdapterCapabilities`, `SpawnOptions`, `NormalizedEvent`.
- `src/internal/queue.ts` — `AsyncEventQueue<T>` (push/close/async-iterate).
- `src/testing/fake.ts` — `FakeAdapter`.
- `src/claude/normalize.ts`, `src/claude/adapter.ts`.
- `src/codex-sdk/normalize.ts`, `src/codex-sdk/adapter.ts`.
- `src/codex-app-server/protocol.ts` — vendored subset of generated types.
- `src/codex-app-server/client.ts` — JSON-RPC-over-stdio client.
- `src/codex-app-server/normalize.ts`, `src/codex-app-server/adapter.ts`.
- `src/index.ts` — public exports.
- Tests co-located as `*.test.ts`; live tests as `*.live.test.ts`.

> **Commit convention (CLAUDE.md):** Conventional Commits, scope `adapter`. **Never** add a `Co-Authored-By: Claude` or `🤖 Generated with` trailer. Work on branch `main` (approved). Use absolute Windows paths with backslashes for all file ops. Intra-package imports use the `.js` extension (ESM `Bundler` resolution), e.g. `from "./types.js"`.

---

## Task 1: Package scaffold + shared types

**Files:**
- Modify: `packages/adapter/package.json`
- Create: `packages/adapter/tsconfig.json`
- Create: `packages/adapter/tsup.config.ts`
- Create: `packages/adapter/src/types.ts`
- Create: `packages/adapter/src/index.ts`
- Test: `packages/adapter/src/types.test.ts`

- [ ] **Step 1: Replace `packages/adapter/package.json`**

```json
{
  "name": "@cadre/adapter",
  "version": "0.0.0",
  "private": true,
  "description": "Agent adapters that drive Claude and Codex natively and normalize them into @cadre/protocol events. See DESIGN.md §4.2.",
  "license": "MIT",
  "type": "module",
  "main": "./dist/index.js",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "files": ["dist"],
  "scripts": {
    "build": "tsup",
    "test": "vitest run --exclude '**/*.live.test.ts'",
    "test:live": "vitest run **/*.live.test.ts",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@cadre/protocol": "workspace:*",
    "@anthropic-ai/claude-agent-sdk": "^0.3.168",
    "@openai/codex-sdk": "^0.137.0"
  },
  "devDependencies": {
    "tsup": "^8.0.0",
    "typescript": "^5.4.0",
    "vitest": "^1.6.0"
  }
}
```

- [ ] **Step 2: Create `packages/adapter/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

- [ ] **Step 3: Create `packages/adapter/tsup.config.ts`**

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

- [ ] **Step 4: Create `packages/adapter/src/types.ts`**

```ts
import type { Vendor, EventKind } from "@cadre/protocol";

export type NormalizedEvent = { kind: EventKind; data: unknown };

export interface AdapterCapabilities {
  interactiveApprovals: boolean;
}

export interface SpawnOptions {
  cwd: string;
  args?: Record<string, unknown>;
}

export interface AgentSession {
  readonly events: AsyncIterable<NormalizedEvent>;
  send(text: string): Promise<void>;
  respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    scope: "once" | "session",
  ): Promise<void>;
  stop(): Promise<void>;
}

export interface AgentAdapter {
  readonly id: string;
  readonly vendor: Vendor;
  readonly capabilities: AdapterCapabilities;
  start(opts: SpawnOptions): Promise<AgentSession>;
}
```

- [ ] **Step 5: Create `packages/adapter/src/index.ts`**

```ts
export type {
  NormalizedEvent,
  AdapterCapabilities,
  SpawnOptions,
  AgentSession,
  AgentAdapter,
} from "./types.js";
```

- [ ] **Step 6: Write the failing test** — `packages/adapter/src/types.test.ts`

```ts
import { describe, it, expectTypeOf } from "vitest";
import type { AgentAdapter, NormalizedEvent } from "./index.js";

describe("public types", () => {
  it("AgentAdapter exposes id, vendor, capabilities, start", () => {
    expectTypeOf<AgentAdapter>().toHaveProperty("id");
    expectTypeOf<AgentAdapter>().toHaveProperty("vendor");
    expectTypeOf<AgentAdapter>().toHaveProperty("capabilities");
    expectTypeOf<AgentAdapter>().toHaveProperty("start");
  });

  it("NormalizedEvent has kind and data", () => {
    expectTypeOf<NormalizedEvent>().toHaveProperty("kind");
    expectTypeOf<NormalizedEvent>().toHaveProperty("data");
  });
});
```

- [ ] **Step 7: Install dependencies**

Run (repo root): `pnpm install`
Expected: resolves; `@cadre/protocol` linked via workspace; esbuild build approved (pnpm-workspace `allowBuilds` already set).

- [ ] **Step 8: Run test, build, typecheck**

Run: `pnpm --filter @cadre/adapter test && pnpm --filter @cadre/adapter build && pnpm --filter @cadre/adapter typecheck`
Expected: test PASS (type-only), `dist/index.js` + `dist/index.d.ts` emitted, typecheck exits 0.

- [ ] **Step 9: Commit**

```bash
git add packages/adapter pnpm-lock.yaml
git commit -m "build(adapter): scaffold package and shared adapter interface"
```

---

## Task 2: AsyncEventQueue primitive

**Files:**
- Create: `packages/adapter/src/internal/queue.ts`
- Test: `packages/adapter/src/internal/queue.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/adapter/src/internal/queue.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "./queue.js";

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("AsyncEventQueue", () => {
  it("yields pushed items then ends on close", async () => {
    const q = new AsyncEventQueue<number>();
    q.push(1);
    q.push(2);
    q.close();
    expect(await collect(q)).toEqual([1, 2]);
  });

  it("delivers an item pushed after the consumer is waiting", async () => {
    const q = new AsyncEventQueue<string>();
    const collected = collect(q);
    q.push("a");
    q.close();
    expect(await collected).toEqual(["a"]);
  });

  it("ignores pushes after close", async () => {
    const q = new AsyncEventQueue<number>();
    q.push(1);
    q.close();
    q.push(2);
    expect(await collect(q)).toEqual([1]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./queue.js`.

- [ ] **Step 3: Create `packages/adapter/src/internal/queue.ts`**

```ts
/** Single-consumer async queue: push items, close to end iteration. */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    let waiter: ((r: IteratorResult<T>) => void) | undefined;
    while ((waiter = this.waiters.shift())) {
      waiter({ value: undefined as never, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift() as T;
        continue;
      }
      if (this.closed) return;
      const result = await new Promise<IteratorResult<T>>((resolve) =>
        this.waiters.push(resolve),
      );
      if (result.done) return;
      yield result.value;
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/internal
git commit -m "feat(adapter): add AsyncEventQueue primitive"
```

---

## Task 3: FakeAdapter test double

**Files:**
- Create: `packages/adapter/src/testing/fake.ts`
- Test: `packages/adapter/src/testing/fake.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/adapter/src/testing/fake.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./fake.js";
import type { NormalizedEvent } from "../types.js";

async function collect(it: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("FakeAdapter", () => {
  it("advertises identity and capabilities", () => {
    const a = new FakeAdapter({ scripted: [] });
    expect(a.id).toBe("fake");
    expect(a.vendor).toBe("claude");
    expect(a.capabilities.interactiveApprovals).toBe(true);
  });

  it("emits scripted events then ends", async () => {
    const scripted: NormalizedEvent[] = [
      { kind: "assistant_text", data: { text: "hi" } },
    ];
    const session = await new FakeAdapter({ scripted }).start({ cwd: "/x" });
    expect(await collect(session.events)).toEqual(scripted);
  });

  it("records send and respondPermission calls", async () => {
    const adapter = new FakeAdapter({ scripted: [] });
    const session = await adapter.start({ cwd: "/x" });
    await session.send("hello");
    await session.respondPermission("r-1", "allow", "once");
    expect(adapter.sent).toEqual(["hello"]);
    expect(adapter.decisions).toEqual([{ requestId: "r-1", decision: "allow", scope: "once" }]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./fake.js`.

- [ ] **Step 3: Create `packages/adapter/src/testing/fake.ts`**

```ts
import { AsyncEventQueue } from "../internal/queue.js";
import type {
  AgentAdapter,
  AgentSession,
  NormalizedEvent,
  SpawnOptions,
} from "../types.js";

export interface FakeAdapterOptions {
  scripted: NormalizedEvent[];
}

export class FakeAdapter implements AgentAdapter {
  readonly id = "fake";
  readonly vendor = "claude" as const;
  readonly capabilities = { interactiveApprovals: true };
  readonly sent: string[] = [];
  readonly decisions: { requestId: string; decision: string; scope: string }[] = [];

  constructor(private readonly options: FakeAdapterOptions) {}

  async start(_opts: SpawnOptions): Promise<AgentSession> {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    for (const ev of this.options.scripted) queue.push(ev);
    queue.close();
    const self = this;
    return {
      events: queue,
      async send(text) {
        self.sent.push(text);
      },
      async respondPermission(requestId, decision, scope) {
        self.decisions.push({ requestId, decision, scope });
      },
      async stop() {},
    };
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/testing
git commit -m "feat(adapter): add FakeAdapter test double"
```

---

## Task 4: Claude normalize (pure)

**Files:**
- Create: `packages/adapter/src/claude/normalize.ts`
- Test: `packages/adapter/src/claude/normalize.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/adapter/src/claude/normalize.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { normalizeClaude } from "./normalize.js";

describe("normalizeClaude", () => {
  it("maps assistant text and tool_use blocks", () => {
    const msg = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "working on it" },
          { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "ls" } },
        ],
      },
    };
    expect(normalizeClaude(msg)).toEqual([
      { kind: "assistant_text", data: { text: "working on it" } },
      { kind: "tool_call", data: { toolCallId: "tu-1", name: "Bash", input: { command: "ls" } } },
    ]);
  });

  it("maps a user tool_result block", () => {
    const msg = {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu-1", content: "file1\nfile2", is_error: false },
        ],
      },
    };
    expect(normalizeClaude(msg)).toEqual([
      { kind: "tool_result", data: { toolCallId: "tu-1", output: "file1\nfile2", isError: false } },
    ]);
  });

  it("maps result success to status and error subtype to error", () => {
    expect(normalizeClaude({ type: "result", subtype: "success", is_error: false, result: "done" }))
      .toEqual([{ kind: "status", data: { phase: "result", detail: "done" } }]);
    expect(normalizeClaude({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" }))
      .toEqual([{ kind: "error", data: { message: "boom" } }]);
  });

  it("maps system init to status and drops unknown messages", () => {
    expect(normalizeClaude({ type: "system", subtype: "init", session_id: "s" }))
      .toEqual([{ kind: "status", data: { phase: "init" } }]);
    expect(normalizeClaude({ type: "wat" })).toEqual([]);
    expect(normalizeClaude(null)).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./normalize.js`.

- [ ] **Step 3: Create `packages/adapter/src/claude/normalize.ts`**

```ts
import type { NormalizedEvent } from "../types.js";

/** Maps one Claude Agent SDK message to zero or more normalized events. Pure. */
export function normalizeClaude(raw: unknown): NormalizedEvent[] {
  if (!raw || typeof raw !== "object") return [];
  const msg = raw as Record<string, any>;

  switch (msg.type) {
    case "assistant":
      return blocksOf(msg).flatMap(assistantBlock);
    case "user":
      return blocksOf(msg).flatMap(userBlock);
    case "system":
      return msg.subtype === "init"
        ? [{ kind: "status", data: { phase: "init" } }]
        : [{ kind: "status", data: { phase: String(msg.subtype ?? "system") } }];
    case "result":
      return msg.is_error
        ? [{ kind: "error", data: { message: String(msg.result ?? msg.subtype ?? "error") } }]
        : [{ kind: "status", data: { phase: "result", detail: msg.result } }];
    default:
      return [];
  }
}

function blocksOf(msg: Record<string, any>): Record<string, any>[] {
  const content = msg.message?.content;
  return Array.isArray(content) ? content : [];
}

function assistantBlock(block: Record<string, any>): NormalizedEvent[] {
  if (block.type === "text") return [{ kind: "assistant_text", data: { text: block.text } }];
  if (block.type === "tool_use")
    return [{ kind: "tool_call", data: { toolCallId: block.id, name: block.name, input: block.input } }];
  return [];
}

function userBlock(block: Record<string, any>): NormalizedEvent[] {
  if (block.type === "tool_result")
    return [{
      kind: "tool_result",
      data: {
        toolCallId: block.tool_use_id,
        output: typeof block.content === "string" ? block.content : JSON.stringify(block.content),
        isError: block.is_error === true,
      },
    }];
  return [];
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/claude/normalize.ts packages/adapter/src/claude/normalize.test.ts
git commit -m "feat(adapter): add Claude event normalizer"
```

---

## Task 5: ClaudeAdapter live wrapper (injectable query)

**Files:**
- Create: `packages/adapter/src/claude/adapter.ts`
- Test: `packages/adapter/src/claude/adapter.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/adapter/src/claude/adapter.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { ClaudeAdapter } from "./adapter.js";
import type { NormalizedEvent } from "../types.js";

// Minimal fake Query: yields scripted messages, exposes interrupt/close, and
// invokes canUseTool so we can test the permission bridge.
function fakeQuery(messages: any[], opts: { triggerToolUseId?: string } = {}) {
  return ({ options }: any) => {
    const gen = (async function* () {
      if (opts.triggerToolUseId) {
        // Fire a permission request mid-stream; resolves via respondPermission.
        const result = await options.canUseTool("Bash", { command: "rm -rf /" }, {
          toolUseID: opts.triggerToolUseId,
          signal: new AbortController().signal,
        });
        yield { type: "system", subtype: "init" };
        (gen as any).lastPermission = result;
      }
      for (const m of messages) yield m;
    })() as any;
    gen.interrupt = async () => {};
    gen.close = () => {};
    gen.streamInput = async () => {};
    return gen;
  };
}

async function collect(it: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("ClaudeAdapter", () => {
  it("advertises identity and interactive approvals", () => {
    const a = new ClaudeAdapter({ query: fakeQuery([]) });
    expect(a.id).toBe("claude");
    expect(a.vendor).toBe("claude");
    expect(a.capabilities.interactiveApprovals).toBe(true);
  });

  it("streams normalized events from the query", async () => {
    const adapter = new ClaudeAdapter({
      query: fakeQuery([
        { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } },
      ]),
    });
    const session = await adapter.start({ cwd: "/x" });
    expect(await collect(session.events)).toEqual([
      { kind: "assistant_text", data: { text: "hi" } },
    ]);
  });

  it("emits permission_request and resolves it via respondPermission", async () => {
    const adapter = new ClaudeAdapter({ query: fakeQuery([], { triggerToolUseId: "tu-9" }) });
    const session = await adapter.start({ cwd: "/x" });
    const events: NormalizedEvent[] = [];
    for await (const ev of session.events) {
      events.push(ev);
      if (ev.kind === "permission_request") {
        await session.respondPermission((ev.data as any).requestId, "deny", "once");
      }
    }
    const perm = events.find((e) => e.kind === "permission_request");
    expect(perm?.data).toEqual({ requestId: "tu-9", tool: "Bash", input: { command: "rm -rf /" } });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./adapter.js`.

- [ ] **Step 3: Create `packages/adapter/src/claude/adapter.ts`**

```ts
import { query as defaultQuery } from "@anthropic-ai/claude-agent-sdk";
import { AsyncEventQueue } from "../internal/queue.js";
import { normalizeClaude } from "./normalize.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

type QueryFn = (args: { prompt: unknown; options: Record<string, unknown> }) => any;

export interface ClaudeDeps {
  query: QueryFn;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id = "claude";
  readonly vendor = "claude" as const;
  readonly capabilities = { interactiveApprovals: true };

  constructor(private readonly deps: ClaudeDeps = { query: defaultQuery as unknown as QueryFn }) {}

  async start(opts: SpawnOptions): Promise<AgentSession> {
    return new ClaudeSession(this.deps.query, opts);
  }
}

type PermissionResult =
  | { behavior: "allow" }
  | { behavior: "deny"; message: string };

class ClaudeSession implements AgentSession {
  readonly events = new AsyncEventQueue<NormalizedEvent>();
  private readonly input = new AsyncEventQueue<unknown>();
  private readonly pending = new Map<string, (r: PermissionResult) => void>();
  private readonly query: any;

  constructor(queryFn: QueryFn, opts: SpawnOptions) {
    const self = this;
    async function* inputStream() {
      for await (const m of self.input) yield m;
    }
    this.query = queryFn({
      prompt: inputStream(),
      options: {
        cwd: opts.cwd,
        permissionMode: "default",
        canUseTool: (toolName: string, input: unknown, o: { toolUseID: string }) =>
          new Promise<PermissionResult>((resolve) => {
            self.pending.set(o.toolUseID, resolve);
            self.events.push({
              kind: "permission_request",
              data: { requestId: o.toolUseID, tool: toolName, input },
            });
          }),
        ...(opts.args ?? {}),
      },
    });
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.query) {
        for (const ev of normalizeClaude(msg)) this.events.push(ev);
      }
    } catch (err) {
      this.events.push({ kind: "error", data: { message: errMessage(err) } });
    } finally {
      this.events.close();
    }
  }

  async send(text: string): Promise<void> {
    this.input.push({ type: "user", message: { role: "user", content: text } });
  }

  async respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    _scope: "once" | "session",
  ): Promise<void> {
    const resolve = this.pending.get(requestId);
    if (!resolve) return;
    this.pending.delete(requestId);
    resolve(decision === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "denied by user" });
  }

  async stop(): Promise<void> {
    try {
      await this.query.interrupt?.();
    } catch {
      // best-effort
    }
    this.query.close?.();
    this.input.close();
    this.events.close();
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/claude/adapter.ts packages/adapter/src/claude/adapter.test.ts
git commit -m "feat(adapter): add Claude live adapter with permission bridge"
```

---

## Task 6: Codex-SDK normalize (pure)

**Files:**
- Create: `packages/adapter/src/codex-sdk/normalize.ts`
- Test: `packages/adapter/src/codex-sdk/normalize.test.ts`

> The Codex-SDK `ThreadEvent`/item shapes below follow the documented SDK surface. The opt-in live test (Task 12) validates them against real output; reconcile field names there if they drift.

- [ ] **Step 1: Write the failing test** — `packages/adapter/src/codex-sdk/normalize.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { normalizeCodexSdk } from "./normalize.js";

describe("normalizeCodexSdk", () => {
  it("maps a completed agent_message item to assistant_text", () => {
    const ev = { type: "item.completed", item: { type: "agent_message", text: "hello" } };
    expect(normalizeCodexSdk(ev)).toEqual([{ kind: "assistant_text", data: { text: "hello" } }]);
  });

  it("maps a started command item to tool_call", () => {
    const ev = {
      type: "item.started",
      item: { type: "command_execution", id: "c-1", command: "ls -la" },
    };
    expect(normalizeCodexSdk(ev)).toEqual([
      { kind: "tool_call", data: { toolCallId: "c-1", name: "command_execution", input: { command: "ls -la" } } },
    ]);
  });

  it("maps a completed command item to tool_result", () => {
    const ev = {
      type: "item.completed",
      item: { type: "command_execution", id: "c-1", aggregated_output: "out", exit_code: 0 },
    };
    expect(normalizeCodexSdk(ev)).toEqual([
      { kind: "tool_result", data: { toolCallId: "c-1", output: "out", isError: false } },
    ]);
  });

  it("maps turn.completed to status and turn.failed/error item to error", () => {
    expect(normalizeCodexSdk({ type: "turn.completed", usage: { input_tokens: 1 } }))
      .toEqual([{ kind: "status", data: { phase: "turn.completed", detail: { input_tokens: 1 } } }]);
    expect(normalizeCodexSdk({ type: "turn.failed", error: { message: "nope" } }))
      .toEqual([{ kind: "error", data: { message: "nope" } }]);
    expect(normalizeCodexSdk({ type: "item.completed", item: { type: "error", message: "bad" } }))
      .toEqual([{ kind: "error", data: { message: "bad" } }]);
  });

  it("drops unknown events", () => {
    expect(normalizeCodexSdk({ type: "thread.started" })).toEqual([
      { kind: "status", data: { phase: "thread.started" } },
    ]);
    expect(normalizeCodexSdk({ type: "mystery" })).toEqual([]);
    expect(normalizeCodexSdk(null)).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./normalize.js`.

- [ ] **Step 3: Create `packages/adapter/src/codex-sdk/normalize.ts`**

```ts
import type { NormalizedEvent } from "../types.js";

/** Maps one @openai/codex-sdk ThreadEvent to zero or more normalized events. Pure. */
export function normalizeCodexSdk(raw: unknown): NormalizedEvent[] {
  if (!raw || typeof raw !== "object") return [];
  const ev = raw as Record<string, any>;

  switch (ev.type) {
    case "thread.started":
      return [{ kind: "status", data: { phase: "thread.started" } }];
    case "turn.completed":
      return [{ kind: "status", data: { phase: "turn.completed", detail: ev.usage } }];
    case "turn.failed":
      return [{ kind: "error", data: { message: messageOf(ev.error) } }];
    case "item.started":
      return itemStarted(ev.item);
    case "item.completed":
      return itemCompleted(ev.item);
    default:
      return [];
  }
}

function itemStarted(item: any): NormalizedEvent[] {
  if (!item || typeof item !== "object") return [];
  if (item.type === "agent_message") return [];
  if (isCommand(item.type))
    return [{ kind: "tool_call", data: { toolCallId: item.id, name: item.type, input: { command: item.command } } }];
  return [];
}

function itemCompleted(item: any): NormalizedEvent[] {
  if (!item || typeof item !== "object") return [];
  if (item.type === "agent_message") return [{ kind: "assistant_text", data: { text: item.text } }];
  if (item.type === "error") return [{ kind: "error", data: { message: messageOf(item) } }];
  if (isCommand(item.type))
    return [{
      kind: "tool_result",
      data: {
        toolCallId: item.id,
        output: String(item.aggregated_output ?? ""),
        isError: typeof item.exit_code === "number" ? item.exit_code !== 0 : false,
      },
    }];
  return [];
}

function isCommand(type: unknown): boolean {
  return type === "command_execution" || type === "file_change";
}

function messageOf(x: any): string {
  if (x && typeof x === "object" && typeof x.message === "string") return x.message;
  return String(x ?? "error");
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/codex-sdk/normalize.ts packages/adapter/src/codex-sdk/normalize.test.ts
git commit -m "feat(adapter): add Codex SDK event normalizer"
```

---

## Task 7: CodexSdkAdapter live wrapper (injectable Codex)

**Files:**
- Create: `packages/adapter/src/codex-sdk/adapter.ts`
- Test: `packages/adapter/src/codex-sdk/adapter.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/adapter/src/codex-sdk/adapter.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { CodexSdkAdapter } from "./adapter.js";
import type { NormalizedEvent } from "../types.js";

// Fake Codex: startThread returns a Thread whose runStreamed yields scripted events.
function fakeCodexFactory(scripts: Record<string, any[]>) {
  const runs: string[] = [];
  const factory = () => ({
    startThread: () => ({
      runStreamed: (prompt: string) => {
        runs.push(prompt);
        const events = scripts[prompt] ?? [];
        return { events: (async function* () { for (const e of events) yield e; })() };
      },
    }),
  });
  return { factory, runs };
}

async function collect(it: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("CodexSdkAdapter", () => {
  it("advertises codex identity without interactive approvals", () => {
    const { factory } = fakeCodexFactory({});
    const a = new CodexSdkAdapter({ createCodex: factory });
    expect(a.id).toBe("codex-sdk");
    expect(a.vendor).toBe("codex");
    expect(a.capabilities.interactiveApprovals).toBe(false);
  });

  it("streams normalized events from the first turn", async () => {
    const { factory } = fakeCodexFactory({
      "go": [{ type: "item.completed", item: { type: "agent_message", text: "done" } }],
    });
    const adapter = new CodexSdkAdapter({ createCodex: factory });
    const session = await adapter.start({ cwd: "/x", args: { prompt: "go" } });
    expect(await collect(session.events)).toEqual([
      { kind: "assistant_text", data: { text: "done" } },
    ]);
  });

  it("respondPermission is a no-op (returns without throwing)", async () => {
    const { factory } = fakeCodexFactory({ "": [] });
    const session = await new CodexSdkAdapter({ createCodex: factory }).start({ cwd: "/x" });
    await expect(session.respondPermission("r", "allow", "once")).resolves.toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./adapter.js`.

- [ ] **Step 3: Create `packages/adapter/src/codex-sdk/adapter.ts`**

```ts
import { Codex } from "@openai/codex-sdk";
import { AsyncEventQueue } from "../internal/queue.js";
import { normalizeCodexSdk } from "./normalize.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

type CodexFactory = (...args: any[]) => any;

export interface CodexSdkDeps {
  createCodex: CodexFactory;
}

export class CodexSdkAdapter implements AgentAdapter {
  readonly id = "codex-sdk";
  readonly vendor = "codex" as const;
  readonly capabilities = { interactiveApprovals: false };

  constructor(
    private readonly deps: CodexSdkDeps = { createCodex: () => new Codex() },
  ) {}

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const codex = this.deps.createCodex();
    const thread = codex.startThread({ workingDirectory: opts.cwd });
    return new CodexSdkSession(thread, opts);
  }
}

class CodexSdkSession implements AgentSession {
  readonly events = new AsyncEventQueue<NormalizedEvent>();

  constructor(private readonly thread: any, opts: SpawnOptions) {
    const initialPrompt = typeof opts.args?.prompt === "string" ? opts.args.prompt : "";
    void this.runTurn(initialPrompt);
  }

  private async runTurn(prompt: string): Promise<void> {
    try {
      const { events } = this.thread.runStreamed(prompt);
      for await (const ev of events) {
        for (const out of normalizeCodexSdk(ev)) this.events.push(out);
      }
    } catch (err) {
      this.events.push({ kind: "error", data: { message: err instanceof Error ? err.message : String(err) } });
    }
  }

  async send(text: string): Promise<void> {
    await this.runTurn(text);
  }

  async respondPermission(): Promise<void> {
    // No-op: codex-sdk runs under a static approval policy (capabilities.interactiveApprovals === false).
  }

  async stop(): Promise<void> {
    this.events.close();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/codex-sdk/adapter.ts packages/adapter/src/codex-sdk/adapter.test.ts
git commit -m "feat(adapter): add Codex SDK live adapter (static policy)"
```

---

## Task 8: App-server protocol type subset

**Files:**
- Create: `packages/adapter/src/codex-app-server/protocol.ts`
- Test: `packages/adapter/src/codex-app-server/protocol.test.ts`

- [ ] **Step 1: Generate the version-exact bindings to a temp dir and inspect**

Run: `codex app-server generate-ts --out /tmp/codex-appserver-ts && ls /tmp/codex-appserver-ts | head`
Expected: ~500 `.ts` files. Read these to confirm the exact request method names and param shapes for: `initialize`, starting a thread, and starting a turn, plus the `ServerNotification`/`ServerRequest` unions. (These confirm the literals hand-declared below; if a name differs in this installed version, update the constants to match.)

- [ ] **Step 2: Write the failing test** — `packages/adapter/src/codex-app-server/protocol.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { APPROVAL_METHODS, isApprovalMethod, type JsonRpcMessage } from "./protocol.js";

describe("app-server protocol constants", () => {
  it("recognizes approval server-request methods", () => {
    expect(isApprovalMethod("execCommandApproval")).toBe(true);
    expect(isApprovalMethod("applyPatchApproval")).toBe(true);
    expect(isApprovalMethod("item/commandExecution/requestApproval")).toBe(true);
    expect(isApprovalMethod("turn/completed")).toBe(false);
  });

  it("APPROVAL_METHODS is non-empty", () => {
    expect(APPROVAL_METHODS.length).toBeGreaterThan(0);
  });

  it("JsonRpcMessage type accepts a request shape", () => {
    const m: JsonRpcMessage = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    expect(m.method).toBe("initialize");
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./protocol.js`.

- [ ] **Step 4: Create `packages/adapter/src/codex-app-server/protocol.ts`**

```ts
// Minimal hand-declared subset of the codex app-server JSON-RPC protocol.
// Method literals confirmed against `codex app-server generate-ts` (Task 8 Step 1).

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export function isRequest(m: JsonRpcMessage): m is JsonRpcRequest {
  return "method" in m && "id" in m;
}
export function isNotification(m: JsonRpcMessage): m is JsonRpcNotification {
  return "method" in m && !("id" in m);
}
export function isResponse(m: JsonRpcMessage): m is JsonRpcResponse {
  return !("method" in m) && "id" in m;
}

/** Server→client requests that require an approval reply (subset we handle). */
export const APPROVAL_METHODS = [
  "execCommandApproval",
  "applyPatchApproval",
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
] as const;

export type ApprovalMethod = (typeof APPROVAL_METHODS)[number];

export function isApprovalMethod(method: string): method is ApprovalMethod {
  return (APPROVAL_METHODS as readonly string[]).includes(method);
}

/** Client→server request method names we send. */
export const METHOD = {
  initialize: "initialize",
} as const;
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/adapter/src/codex-app-server/protocol.ts packages/adapter/src/codex-app-server/protocol.test.ts
git commit -m "feat(adapter): add app-server JSON-RPC protocol subset"
```

---

## Task 9: CodexAppServerClient (JSON-RPC over stdio)

**Files:**
- Create: `packages/adapter/src/codex-app-server/client.ts`
- Test: `packages/adapter/src/codex-app-server/client.test.ts`

**Design:** the client is given a `Transport` (a writable line sink + a readable line source) so it can be tested without a real process. It frames newline-delimited JSON, correlates request ids, routes notifications to `onNotification`, and routes server requests to `onServerRequest`.

- [ ] **Step 1: Write the failing test** — `packages/adapter/src/codex-app-server/client.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "../internal/queue.js";
import { JsonRpcClient } from "./client.js";
import type { JsonRpcMessage } from "./protocol.js";

function makeTransport() {
  const incoming = new AsyncEventQueue<JsonRpcMessage>();
  const sent: JsonRpcMessage[] = [];
  return {
    incoming,
    sent,
    transport: {
      send: (m: JsonRpcMessage) => { sent.push(m); },
      messages: incoming as AsyncIterable<JsonRpcMessage>,
    },
  };
}

describe("JsonRpcClient", () => {
  it("resolves a request when a matching response arrives", async () => {
    const { incoming, sent, transport } = makeTransport();
    const client = new JsonRpcClient(transport);
    client.start();
    const p = client.request("initialize", { clientInfo: {} });
    const id = sent[0].id as number;
    incoming.push({ jsonrpc: "2.0", id, result: { ok: true } });
    await expect(p).resolves.toEqual({ ok: true });
  });

  it("rejects a request when an error response arrives", async () => {
    const { incoming, sent, transport } = makeTransport();
    const client = new JsonRpcClient(transport);
    client.start();
    const p = client.request("initialize");
    const id = sent[0].id as number;
    incoming.push({ jsonrpc: "2.0", id, error: { code: -1, message: "bad" } });
    await expect(p).rejects.toThrow("bad");
  });

  it("routes notifications and server requests to handlers", async () => {
    const { incoming, sent, transport } = makeTransport();
    const notifications: JsonRpcMessage[] = [];
    const serverRequests: JsonRpcMessage[] = [];
    const client = new JsonRpcClient(transport, {
      onNotification: (m) => notifications.push(m),
      onServerRequest: (m) => serverRequests.push(m),
    });
    client.start();
    incoming.push({ jsonrpc: "2.0", method: "turn/completed", params: {} });
    incoming.push({ jsonrpc: "2.0", id: 99, method: "execCommandApproval", params: { command: "ls" } });
    await new Promise((r) => setTimeout(r, 0));
    expect(notifications).toHaveLength(1);
    expect((serverRequests[0] as any).method).toBe("execCommandApproval");
  });

  it("respond() sends a result keyed to a server-request id", () => {
    const { sent, transport } = makeTransport();
    const client = new JsonRpcClient(transport);
    client.respond(99, { decision: "approved" });
    expect(sent[0]).toEqual({ jsonrpc: "2.0", id: 99, result: { decision: "approved" } });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./client.js`.

- [ ] **Step 3: Create `packages/adapter/src/codex-app-server/client.ts`**

```ts
import {
  isNotification,
  isRequest,
  isResponse,
  type JsonRpcId,
  type JsonRpcMessage,
} from "./protocol.js";

export interface Transport {
  send(message: JsonRpcMessage): void;
  messages: AsyncIterable<JsonRpcMessage>;
}

export interface ClientHandlers {
  onNotification?: (message: JsonRpcMessage) => void;
  onServerRequest?: (message: JsonRpcMessage) => void;
}

export class JsonRpcClient {
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(
    private readonly transport: Transport,
    private readonly handlers: ClientHandlers = {},
  ) {}

  start(): void {
    void this.pump();
  }

  private async pump(): Promise<void> {
    for await (const message of this.transport.messages) {
      if (isResponse(message)) {
        const entry = this.pending.get(message.id);
        if (!entry) continue;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message));
        else entry.resolve(message.result);
      } else if (isRequest(message)) {
        this.handlers.onServerRequest?.(message);
      } else if (isNotification(message)) {
        this.handlers.onNotification?.(message);
      }
    }
    for (const { reject } of this.pending.values()) reject(new Error("transport closed"));
    this.pending.clear();
  }

  request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.transport.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.transport.send({ jsonrpc: "2.0", method, params });
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.transport.send({ jsonrpc: "2.0", id, result });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/codex-app-server/client.ts packages/adapter/src/codex-app-server/client.test.ts
git commit -m "feat(adapter): add app-server JSON-RPC client"
```

---

## Task 10: App-server normalize (pure)

**Files:**
- Create: `packages/adapter/src/codex-app-server/normalize.ts`
- Test: `packages/adapter/src/codex-app-server/normalize.test.ts`

> Maps `ServerNotification` params to events. Approval `ServerRequest`s are NOT handled here (the wrapper turns them into `permission_request` — Task 11), because they carry a JSON-RPC `id` the wrapper must correlate.

- [ ] **Step 1: Write the failing test** — `packages/adapter/src/codex-app-server/normalize.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { normalizeAppServerNotification } from "./normalize.js";

describe("normalizeAppServerNotification", () => {
  it("maps agentMessage delta to assistant_text", () => {
    expect(normalizeAppServerNotification("item/agentMessage/delta", { delta: "hel" }))
      .toEqual([{ kind: "assistant_text", data: { text: "hel" } }]);
  });

  it("maps turn lifecycle to status", () => {
    expect(normalizeAppServerNotification("turn/started", {}))
      .toEqual([{ kind: "status", data: { phase: "turn/started" } }]);
    expect(normalizeAppServerNotification("turn/completed", { usage: { x: 1 } }))
      .toEqual([{ kind: "status", data: { phase: "turn/completed", detail: { usage: { x: 1 } } } }]);
  });

  it("maps error notification to error", () => {
    expect(normalizeAppServerNotification("error", { message: "kaboom" }))
      .toEqual([{ kind: "error", data: { message: "kaboom" } }]);
  });

  it("maps a started command item to tool_call", () => {
    expect(normalizeAppServerNotification("item/started", { item: { id: "i-1", type: "commandExecution", command: "ls" } }))
      .toEqual([{ kind: "tool_call", data: { toolCallId: "i-1", name: "commandExecution", input: { command: "ls" } } }]);
  });

  it("drops unrecognized notifications", () => {
    expect(normalizeAppServerNotification("thread/tokenUsage/updated", {})).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./normalize.js`.

- [ ] **Step 3: Create `packages/adapter/src/codex-app-server/normalize.ts`**

```ts
import type { NormalizedEvent } from "../types.js";

/** Maps one app-server ServerNotification (method + params) to normalized events. Pure. */
export function normalizeAppServerNotification(method: string, params: unknown): NormalizedEvent[] {
  const p = (params ?? {}) as Record<string, any>;
  switch (method) {
    case "item/agentMessage/delta":
      return [{ kind: "assistant_text", data: { text: String(p.delta ?? "") } }];
    case "turn/started":
    case "thread/started":
      return [{ kind: "status", data: { phase: method } }];
    case "turn/completed":
      return [{ kind: "status", data: { phase: method, detail: p } }];
    case "turn/failed":
      return [{ kind: "error", data: { message: messageOf(p.error ?? p) } }];
    case "error":
      return [{ kind: "error", data: { message: messageOf(p) } }];
    case "item/started":
      return itemStarted(p.item);
    case "item/completed":
      return itemCompleted(p.item);
    default:
      return [];
  }
}

function itemStarted(item: any): NormalizedEvent[] {
  if (!item || typeof item !== "object") return [];
  if (item.type === "commandExecution")
    return [{ kind: "tool_call", data: { toolCallId: item.id, name: item.type, input: { command: item.command } } }];
  return [];
}

function itemCompleted(item: any): NormalizedEvent[] {
  if (!item || typeof item !== "object") return [];
  if (item.type === "agentMessage") return [{ kind: "assistant_text", data: { text: String(item.text ?? "") } }];
  if (item.type === "commandExecution")
    return [{
      kind: "tool_result",
      data: { toolCallId: item.id, output: String(item.aggregatedOutput ?? ""), isError: item.exitCode ? item.exitCode !== 0 : false },
    }];
  return [];
}

function messageOf(x: any): string {
  if (x && typeof x === "object" && typeof x.message === "string") return x.message;
  return String(x ?? "error");
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/codex-app-server/normalize.ts packages/adapter/src/codex-app-server/normalize.test.ts
git commit -m "feat(adapter): add app-server notification normalizer"
```

---

## Task 11: CodexAppServerAdapter live wrapper

**Files:**
- Create: `packages/adapter/src/codex-app-server/adapter.ts`
- Test: `packages/adapter/src/codex-app-server/adapter.test.ts`

**Design:** the adapter is given an injectable `connect()` that returns a `JsonRpcClient` (real implementation spawns `codex app-server` and wires a stdio line `Transport`; tests pass a fake-transport-backed client). It wires `onNotification` → `normalize` → events queue, and `onServerRequest` → emit `permission_request` (storing the JSON-RPC id) so `respondPermission` can reply.

- [ ] **Step 1: Write the failing test** — `packages/adapter/src/codex-app-server/adapter.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "../internal/queue.js";
import { JsonRpcClient } from "./client.js";
import { CodexAppServerAdapter } from "./adapter.js";
import type { JsonRpcMessage } from "./protocol.js";
import type { NormalizedEvent } from "../types.js";

function fakeClient() {
  const incoming = new AsyncEventQueue<JsonRpcMessage>();
  const sent: JsonRpcMessage[] = [];
  const client = new JsonRpcClient(
    { send: (m) => sent.push(m), messages: incoming },
    {},
  );
  // initialize/thread/turn requests resolve immediately by auto-responding.
  const origRequest = client.request.bind(client);
  (client as any).request = (method: string, params?: unknown) => {
    const p = origRequest(method, params);
    const last = sent[sent.length - 1];
    if (last && "id" in last) incoming.push({ jsonrpc: "2.0", id: last.id, result: {} });
    return p;
  };
  return { incoming, sent, client };
}

async function take(it: AsyncIterable<NormalizedEvent>, n: number): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const x of it) { out.push(x); if (out.length >= n) break; }
  return out;
}

describe("CodexAppServerAdapter", () => {
  it("advertises codex identity with interactive approvals", () => {
    const { client } = fakeClient();
    const a = new CodexAppServerAdapter({ connect: () => client });
    expect(a.id).toBe("codex-app-server");
    expect(a.vendor).toBe("codex");
    expect(a.capabilities.interactiveApprovals).toBe(true);
  });

  it("streams normalized notifications", async () => {
    const { incoming, client } = fakeClient();
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({ cwd: "/x" });
    incoming.push({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "hi" } });
    expect(await take(session.events, 1)).toEqual([{ kind: "assistant_text", data: { text: "hi" } }]);
  });

  it("turns an approval server-request into permission_request and replies on decision", async () => {
    const { incoming, sent, client } = fakeClient();
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({ cwd: "/x" });
    incoming.push({ jsonrpc: "2.0", id: 77, method: "execCommandApproval", params: { command: "rm" } });
    const [perm] = await take(session.events, 1);
    expect(perm.kind).toBe("permission_request");
    expect((perm.data as any).requestId).toBe("77");
    await session.respondPermission("77", "allow", "once");
    const reply = sent.find((m) => "id" in m && (m as any).id === 77 && "result" in m);
    expect(reply).toBeDefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — cannot resolve `./adapter.js`.

- [ ] **Step 3: Create `packages/adapter/src/codex-app-server/adapter.ts`**

```ts
import { spawn } from "node:child_process";
import { AsyncEventQueue } from "../internal/queue.js";
import { JsonRpcClient, type Transport } from "./client.js";
import { isApprovalMethod, type JsonRpcMessage } from "./protocol.js";
import { normalizeAppServerNotification } from "./normalize.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

export interface CodexAppServerDeps {
  connect: (opts: SpawnOptions) => JsonRpcClient;
}

export class CodexAppServerAdapter implements AgentAdapter {
  readonly id = "codex-app-server";
  readonly vendor = "codex" as const;
  readonly capabilities = { interactiveApprovals: true };

  constructor(
    private readonly deps: CodexAppServerDeps = { connect: defaultConnect },
  ) {}

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const session = new CodexAppServerSession(this.deps.connect(opts));
    await session.init(opts);
    return session;
  }
}

class CodexAppServerSession implements AgentSession {
  readonly events = new AsyncEventQueue<NormalizedEvent>();
  private readonly approvals = new Map<string, JsonRpcMessage>();

  constructor(private readonly client: JsonRpcClient) {
    (this.client as any).handlers = {
      onNotification: (m: JsonRpcMessage) => {
        for (const ev of normalizeAppServerNotification((m as any).method, (m as any).params)) {
          this.events.push(ev);
        }
      },
      onServerRequest: (m: JsonRpcMessage) => {
        const method = (m as any).method as string;
        if (!isApprovalMethod(method)) return;
        const requestId = String((m as any).id);
        this.approvals.set(requestId, m);
        this.events.push({ kind: "permission_request", data: { requestId, tool: method, input: (m as any).params } });
      },
    };
    this.client.start();
  }

  async init(opts: SpawnOptions): Promise<void> {
    await this.client.request("initialize", { clientInfo: { name: "cadre-adapter" }, cwd: opts.cwd });
  }

  async send(text: string): Promise<void> {
    this.client.notify("turn/start", { input: text });
  }

  async respondPermission(requestId: string, decision: "allow" | "deny", _scope: "once" | "session"): Promise<void> {
    const req = this.approvals.get(requestId);
    if (!req) return;
    this.approvals.delete(requestId);
    this.client.respond((req as any).id, { decision: decision === "allow" ? "approved" : "denied" });
  }

  async stop(): Promise<void> {
    this.events.close();
  }
}

function defaultConnect(opts: SpawnOptions): JsonRpcClient {
  const child = spawn("codex", ["app-server"], { cwd: opts.cwd, stdio: ["pipe", "pipe", "inherit"] });
  const transport = stdioTransport(child);
  return new JsonRpcClient(transport);
}

function stdioTransport(child: ReturnType<typeof spawn>): Transport {
  const incoming = new AsyncEventQueue<JsonRpcMessage>();
  let buffer = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        try {
          incoming.push(JSON.parse(line) as JsonRpcMessage);
        } catch {
          // ignore non-JSON lines
        }
      }
    }
  });
  child.on("close", () => incoming.close());
  return {
    send: (m) => child.stdin!.write(JSON.stringify(m) + "\n"),
    messages: incoming,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS.

> Note: the test reassigns the client's handlers via the same `handlers` field the constructor writes. Because `JsonRpcClient` reads `this.handlers` on each message (Task 9), the session sets `(client as any).handlers` before `start()`. This is the one seam where the wrapper mutates the client; it is intentional and covered by the test.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/codex-app-server/adapter.ts packages/adapter/src/codex-app-server/adapter.test.ts
git commit -m "feat(adapter): add Codex app-server live adapter with approvals"
```

---

## Task 12: Public exports, live tests, full verification

**Files:**
- Modify: `packages/adapter/src/index.ts`
- Create: `packages/adapter/src/claude/adapter.live.test.ts`
- Create: `packages/adapter/src/codex-sdk/adapter.live.test.ts`
- Create: `packages/adapter/src/codex-app-server/adapter.live.test.ts`
- Test: `packages/adapter/src/index.test.ts`

- [ ] **Step 1: Replace `packages/adapter/src/index.ts`**

```ts
export type {
  NormalizedEvent,
  AdapterCapabilities,
  SpawnOptions,
  AgentSession,
  AgentAdapter,
} from "./types.js";

export { AsyncEventQueue } from "./internal/queue.js";
export { FakeAdapter } from "./testing/fake.js";

export { ClaudeAdapter } from "./claude/adapter.js";
export { normalizeClaude } from "./claude/normalize.js";

export { CodexSdkAdapter } from "./codex-sdk/adapter.js";
export { normalizeCodexSdk } from "./codex-sdk/normalize.js";

export { CodexAppServerAdapter } from "./codex-app-server/adapter.js";
export { normalizeAppServerNotification } from "./codex-app-server/normalize.js";
export { JsonRpcClient } from "./codex-app-server/client.js";
```

- [ ] **Step 2: Write the failing test** — `packages/adapter/src/index.test.ts`

```ts
import { describe, it, expect } from "vitest";
import * as adapter from "./index.js";

describe("public API", () => {
  it("exports all three adapters and the fake", () => {
    expect(adapter.ClaudeAdapter).toBeTypeOf("function");
    expect(adapter.CodexSdkAdapter).toBeTypeOf("function");
    expect(adapter.CodexAppServerAdapter).toBeTypeOf("function");
    expect(adapter.FakeAdapter).toBeTypeOf("function");
  });

  it("each adapter advertises a distinct id and correct capabilities", () => {
    const claude = new adapter.ClaudeAdapter();
    const sdk = new adapter.CodexSdkAdapter();
    const appserver = new adapter.CodexAppServerAdapter();
    expect([claude.id, sdk.id, appserver.id]).toEqual(["claude", "codex-sdk", "codex-app-server"]);
    expect(claude.capabilities.interactiveApprovals).toBe(true);
    expect(sdk.capabilities.interactiveApprovals).toBe(false);
    expect(appserver.capabilities.interactiveApprovals).toBe(true);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test`
Expected: FAIL — most exports `undefined` (index only re-exported types before).

- [ ] **Step 4: Create the three opt-in live tests**

`packages/adapter/src/claude/adapter.live.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { ClaudeAdapter } from "./adapter.js";

const RUN = process.env.CADRE_LIVE_ADAPTER === "claude";

describe.skipIf(!RUN)("ClaudeAdapter (live)", () => {
  it("streams a normalized assistant_text from a trivial prompt", async () => {
    const session = await new ClaudeAdapter().start({ cwd: process.cwd() });
    await session.send("Reply with the single word: pong");
    let sawText = false;
    for await (const ev of session.events) {
      if (ev.kind === "assistant_text") { sawText = true; break; }
      if (ev.kind === "error") throw new Error(JSON.stringify(ev.data));
    }
    await session.stop();
    expect(sawText).toBe(true);
  }, 60_000);
});
```

`packages/adapter/src/codex-sdk/adapter.live.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { CodexSdkAdapter } from "./adapter.js";

const RUN = process.env.CADRE_LIVE_ADAPTER === "codex-sdk";

describe.skipIf(!RUN)("CodexSdkAdapter (live)", () => {
  it("streams a normalized assistant_text from a trivial prompt", async () => {
    const session = await new CodexSdkAdapter().start({
      cwd: process.cwd(),
      args: { prompt: "Reply with the single word: pong" },
    });
    let sawText = false;
    for await (const ev of session.events) {
      if (ev.kind === "assistant_text") { sawText = true; break; }
      if (ev.kind === "error") throw new Error(JSON.stringify(ev.data));
    }
    await session.stop();
    expect(sawText).toBe(true);
  }, 60_000);
});
```

`packages/adapter/src/codex-app-server/adapter.live.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { CodexAppServerAdapter } from "./adapter.js";

const RUN = process.env.CADRE_LIVE_ADAPTER === "codex-app-server";

describe.skipIf(!RUN)("CodexAppServerAdapter (live)", () => {
  it("streams a normalized assistant_text from a trivial prompt", async () => {
    const session = await new CodexAppServerAdapter().start({ cwd: process.cwd() });
    await session.send("Reply with the single word: pong");
    let sawText = false;
    for await (const ev of session.events) {
      if (ev.kind === "assistant_text") { sawText = true; break; }
      if (ev.kind === "error") throw new Error(JSON.stringify(ev.data));
    }
    await session.stop();
    expect(sawText).toBe(true);
  }, 60_000);
});
```

- [ ] **Step 5: Run the default suite (live tests skipped)**

Run: `pnpm --filter @cadre/adapter test`
Expected: PASS; the three `*.live.test.ts` files are excluded by the `test` script's `--exclude` glob, and would skip anyway via `skipIf`.

- [ ] **Step 6: Verify build and typecheck**

Run: `pnpm --filter @cadre/adapter build && pnpm --filter @cadre/adapter typecheck`
Expected: `dist/index.js` + `dist/index.d.ts` emitted; typecheck exits 0.

- [ ] **Step 7: (Optional, manual) run one live adapter to validate real shapes**

Run: `CADRE_LIVE_ADAPTER=claude pnpm --filter @cadre/adapter test:live`
Expected: the Claude live test passes against the real SDK. If `normalize` field names drift from the inline fixtures, reconcile `normalizeClaude` / `normalizeCodexSdk` / `normalizeAppServerNotification` and their unit tests. (Requires credentials/tools; not part of CI.)

- [ ] **Step 8: Commit**

```bash
git add packages/adapter/src/index.ts packages/adapter/src/index.test.ts packages/adapter/src/**/*.live.test.ts
git commit -m "feat(adapter): export public api and add opt-in live tests"
```

---

## Self-Review

**Spec coverage:**
- Shared interface (`AgentAdapter`/`AgentSession`/`AdapterCapabilities`/`SpawnOptions`/`NormalizedEvent`) → Task 1. ✓
- Distinct `id` per adapter, `vendor` from protocol → Tasks 5/7/11, asserted in Task 12. ✓
- `capabilities.interactiveApprovals` advertised (Claude true, codex-sdk false, app-server true) → Tasks 5/7/11, asserted Task 12. ✓
- Pure per-adapter `normalize` (fixture-tested) → Tasks 4/6/10. ✓
- Output boundary = inner `{kind,data}` events → all normalizers; data shapes documented up front. ✓
- Claude wrapper via `query()` + `canUseTool` permission bridge → Task 5. ✓
- Codex-SDK wrapper via `startThread`/`runStreamed`, no-op approvals → Task 7. ✓
- App-server: JSON-RPC client (Task 9), protocol subset incl. approval methods (Task 8), notification normalizer (Task 10), wrapper turning approval server-requests into `permission_request` + reply (Task 11). ✓
- FakeAdapter test double → Task 3. ✓
- Error handling (errors as `error` events, `normalize` never throws, stdio close ends stream) → normalizers + wrappers (try/catch/finally), client `pump` rejects pending on close. ✓
- Testing: deterministic unit tests + client framing test + opt-in live behind `CADRE_LIVE_ADAPTER` → Tasks 9/12. ✓
- Package layout & tooling (tsup/Vitest/tsconfig.base) → Task 1; layout matches spec (incl. `internal/queue.ts` added as shared infra, a reasonable refinement). ✓
- Verified API references (SDK versions, app-server generate-ts) → Task 8 Step 1 regenerates and confirms. ✓

**Placeholder scan:** No TBD/TODO; every code/command step is concrete. The app-server method literals are hand-declared in Task 8 with a generate-ts confirmation step rather than left blank.

**Type consistency:** `NormalizedEvent`, `AgentAdapter`, `AgentSession`, `AsyncEventQueue`, `JsonRpcClient`/`Transport`/`JsonRpcMessage`, `normalizeClaude`/`normalizeCodexSdk`/`normalizeAppServerNotification` names are consistent across tasks and the final `index.ts`. `normalize` returns `NormalizedEvent[]` everywhere (documented refinement of the spec's `| null`). The `data` shapes match the table at the top in every normalizer and wrapper.

**Known risk (flagged, not a placeholder):** the exact Codex-SDK item type strings (`command_execution`/`file_change`) and app-server param field names (`aggregatedOutput`, `exitCode`, `turn/start` input shape) follow documented conventions but are only confirmed by the opt-in live run (Task 12 Step 7) and the generate-ts inspection (Task 8 Step 1). Unit tests pin the normalizers to these assumed shapes; if live output differs, the reconcile step updates both code and tests together.
