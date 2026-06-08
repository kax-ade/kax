# Desktop GUI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the Phase 1b Tauri 2 desktop GUI as a second thin consumer of the Phase 1a engine, plus the minimal engine additions (`session.list`, `session.attach`, `session.lifecycle`, bounded replay) that make a usable session list possible.

**Architecture:** The GUI is a React + TypeScript + Vite app in a minimal Tauri 2 shell. It reuses `@cadre/transport`'s `TransportClient` over the webview's native `WebSocket` (browser-safe subpath export, no Node `ws`). A non-React `engine/` wrapper is the only seam to the daemon; a Zustand `store/` holds connection/session/transcript state keyed and deduped by `seq`. The daemon gains a per-session bounded event buffer and replies targeted (per-connection) to `session.list`/`session.attach`, while live events keep broadcasting.

**Tech Stack:** TypeScript, Zod (protocol), `ws` (daemon only), React 18, Zustand, Vite, Tauri 2, Vitest (+ jsdom + @testing-library/react).

**Spec:** `docs/superpowers/specs/2026-06-08-desktop-gui-design.md`

---

## File structure

**Engine additions (existing packages):**
- `packages/protocol/src/commands.ts` — add `SessionList`, `SessionAttach` to the command union.
- `packages/protocol/src/events.ts` — add `SessionSummary`, `SessionListResult`, `SessionLifecycle` to the event union.
- `packages/transport/src/host.ts` — add `ReplyContext` and the `ctx` param to `handle`.
- `packages/transport/src/server.ts` — build a per-connection `ctx.reply` and pass it to `host.handle`.
- `packages/transport/src/client.ts` — re-export point for the browser-safe entry (`packages/transport/src/client-entry.ts` + package export `./client`).
- `packages/daemon/src/session.ts` — bounded event buffer + `buffered(fromSeq)` + `onClose` callback.
- `packages/daemon/src/manager.ts` — track `SessionSummary`, emit `session.lifecycle`, answer `session.list`/`session.attach` via `ctx.reply`.

**New GUI package `packages/client/`:**
- `src/engine/engine.ts` — `createEngine()` over `TransportClient`.
- `src/store/store.ts` — Zustand store (connection, sessions, transcripts, settings).
- `src/components/{ConnectionBar,SessionSidebar,TranscriptView,PermissionPrompt,MessageInput}.tsx`.
- `src/App.tsx`, `src/main.tsx`, `index.html`, `vite.config.ts`, `tsconfig.json`, `package.json`, `src-tauri/`.

---

## Part A — Engine additions

### Task 1: Protocol — new commands `session.list` and `session.attach`

**Files:**
- Modify: `packages/protocol/src/commands.ts`
- Test: `packages/protocol/src/commands.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/protocol/src/commands.test.ts`:

```ts
import { ClientCommand } from "./commands.js";

describe("session.list / session.attach commands", () => {
  it("accepts session.list", () => {
    const parsed = ClientCommand.parse({ type: "session.list" });
    expect(parsed).toEqual({ type: "session.list" });
  });

  it("accepts session.attach with default fromSeq 0", () => {
    const parsed = ClientCommand.parse({ type: "session.attach", sessionId: "s-1" });
    expect(parsed).toEqual({ type: "session.attach", sessionId: "s-1", fromSeq: 0 });
  });

  it("accepts session.attach with explicit fromSeq", () => {
    const parsed = ClientCommand.parse({ type: "session.attach", sessionId: "s-1", fromSeq: 5 });
    expect(parsed).toEqual({ type: "session.attach", sessionId: "s-1", fromSeq: 5 });
  });

  it("rejects session.attach with empty sessionId", () => {
    expect(ClientCommand.safeParse({ type: "session.attach", sessionId: "" }).success).toBe(false);
  });
});
```

(If `describe/it/expect` are not already imported at the top of the file, add `import { describe, it, expect } from "vitest";`.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — `session.list` not in the discriminated union.

- [ ] **Step 3: Implement the commands**

In `packages/protocol/src/commands.ts`, add before the `ClientCommand` union:

```ts
export const SessionList = z.object({
  type: z.literal("session.list"),
});
export type SessionListMsg = z.infer<typeof SessionList>;

export const SessionAttach = z.object({
  type: z.literal("session.attach"),
  sessionId: SessionId,
  fromSeq: z.number().int().nonnegative().default(0),
});
export type SessionAttachMsg = z.infer<typeof SessionAttach>;
```

Then extend the union:

```ts
export const ClientCommand = z.discriminatedUnion("type", [
  SessionSpawn,
  SessionInput,
  PermissionDecision,
  SessionList,
  SessionAttach,
]);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/commands.ts packages/protocol/src/commands.test.ts
git commit -m "feat(protocol): add session.list and session.attach commands"
```

---

### Task 2: Protocol — new events `session.list.result` and `session.lifecycle`

**Files:**
- Modify: `packages/protocol/src/events.ts`
- Test: `packages/protocol/src/events.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/protocol/src/events.test.ts`:

```ts
import { DaemonEvent } from "./events.js";

const summary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude" as const,
  cwd: "/x",
  status: "running" as const,
  startedAt: "2026-06-08T10:00:00Z",
  lastSeq: 3,
};

describe("session.list.result / session.lifecycle events", () => {
  it("accepts session.list.result", () => {
    const parsed = DaemonEvent.parse({ type: "session.list.result", sessions: [summary] });
    expect(parsed).toEqual({ type: "session.list.result", sessions: [summary] });
  });

  it("accepts an empty session list", () => {
    expect(DaemonEvent.parse({ type: "session.list.result", sessions: [] })).toEqual({
      type: "session.list.result",
      sessions: [],
    });
  });

  it("accepts session.lifecycle", () => {
    const parsed = DaemonEvent.parse({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary,
    });
    expect(parsed.type).toBe("session.lifecycle");
  });

  it("rejects an invalid lifecycle change", () => {
    expect(
      DaemonEvent.safeParse({ type: "session.lifecycle", sessionId: "s-1", change: "nope", summary }).success,
    ).toBe(false);
  });
});
```

(Add `import { describe, it, expect } from "vitest";` at the top if not present.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — these event types are not in the union.

- [ ] **Step 3: Implement the events**

In `packages/protocol/src/events.ts`, add `Vendor` to the import from primitives:

```ts
import { SessionId, Timestamp, Vendor } from "./primitives.js";
```

Add before the `DaemonEvent` union:

```ts
export const SessionStatus = z.enum(["running", "ended", "error"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const SessionSummary = z.object({
  sessionId: SessionId,
  machineId: SessionId,
  vendor: Vendor,
  cwd: z.string(),
  status: SessionStatus,
  startedAt: Timestamp,
  lastSeq: z.number().int(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

export const SessionListResult = z.object({
  type: z.literal("session.list.result"),
  sessions: z.array(SessionSummary),
});
export type SessionListResultMsg = z.infer<typeof SessionListResult>;

export const SessionLifecycle = z.object({
  type: z.literal("session.lifecycle"),
  sessionId: SessionId,
  change: z.enum(["created", "ended", "error"]),
  summary: SessionSummary,
});
export type SessionLifecycleMsg = z.infer<typeof SessionLifecycle>;
```

Then extend the union:

```ts
export const DaemonEvent = z.discriminatedUnion("type", [
  SessionEvent,
  SessionListResult,
  SessionLifecycle,
]);
```

Note: `machineId` reuses `SessionId` (both are `z.string().min(1)`); using it here avoids importing the `MachineId` primitive separately, but importing `MachineId` instead is equivalent and also fine.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/events.ts packages/protocol/src/events.test.ts
git commit -m "feat(protocol): add session.list.result and session.lifecycle events"
```

---

### Task 3: Transport — per-request reply channel on `SessionHost.handle`

**Files:**
- Modify: `packages/transport/src/host.ts`
- Modify: `packages/transport/src/server.ts`
- Modify: `packages/transport/src/index.ts`
- Test: `packages/transport/src/e2e.test.ts`

- [ ] **Step 1: Write the failing test**

Append a new test to `packages/transport/src/e2e.test.ts`. Replace the existing `FakeSessionHost` class body with one that uses `ctx.reply`, and add a targeted-reply test:

```ts
class ReplyingHost implements SessionHost {
  readonly received: ClientCommandMsg[] = [];
  private readonly handlers = new Set<(e: DaemonEventMsg) => void>();
  handle(command: ClientCommandMsg, ctx: { reply(event: DaemonEventMsg): void }): void {
    this.received.push(command);
    if (command.type === "session.list") {
      ctx.reply({ type: "session.list.result", sessions: [] });
    }
  }
  onEvent(handler: (e: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }
  emit(event: DaemonEventMsg): void { for (const h of this.handlers) h(event); }
}

describe("transport targeted reply", () => {
  it("session.list.result goes only to the requesting client", async () => {
    const host = new ReplyingHost();
    server = new TransportServer(host);
    await server.start();

    const a = new TransportClient(`ws://127.0.0.1:${server.port}`);
    const b = new TransportClient(`ws://127.0.0.1:${server.port}`);
    clients.push(a, b);
    await a.connect();
    await b.connect();

    const gotA: DaemonEventMsg[] = [];
    const gotB: DaemonEventMsg[] = [];
    a.onEvent((e) => gotA.push(e));
    b.onEvent((e) => gotB.push(e));

    a.send({ type: "session.list" });
    await waitFor(() => gotA.length === 1);
    await new Promise((r) => setTimeout(r, 30)); // give B a chance to (not) receive

    expect(gotA[0]).toEqual({ type: "session.list.result", sessions: [] });
    expect(gotB).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/transport test`
Expected: FAIL — `host.handle` is called with one argument; `ctx` is `undefined`, so `ctx.reply` throws (or type error at build).

- [ ] **Step 3: Implement the reply context**

In `packages/transport/src/host.ts`:

```ts
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/** Per-request channel back to the originating client only. */
export interface ReplyContext {
  reply(event: DaemonEventMsg): void;
}

/** Minimal structural interface the transport server bridges (cadred's SessionManager satisfies it). */
export interface SessionHost {
  handle(command: ClientCommandMsg, ctx: ReplyContext): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
}
```

In `packages/transport/src/server.ts`, change `onConnection` to build a `ctx` and pass it:

```ts
  private onConnection(socket: WebSocket): void {
    const unsubscribe = this.host.onEvent((event) => {
      try {
        socket.send(encodeFrame(event));
      } catch (err) {
        this.options.onError?.(err as Error);
      }
    });
    const ctx = {
      reply: (event: DaemonEventMsg) => {
        try {
          socket.send(encodeFrame(event));
        } catch (err) {
          this.options.onError?.(err as Error);
        }
      },
    };
    socket.on("message", (data: { toString(): string }) => {
      const command = decodeClientFrame(data.toString());
      if (command) this.host.handle(command, ctx);
    });
    socket.on("close", unsubscribe);
    socket.on("error", (err) => this.options.onError?.(err));
  }
```

Add the `DaemonEventMsg` type import at the top of `server.ts`:

```ts
import type { DaemonEventMsg } from "@cadre/protocol";
```

In `packages/transport/src/index.ts`, export the new type:

```ts
export type { SessionHost, ReplyContext } from "./host.js";
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/transport test`
Expected: PASS (the existing broadcast test still passes — its `FakeSessionHost.handle(command)` remains structurally assignable to the two-arg signature).

- [ ] **Step 5: Commit**

```bash
git add packages/transport/src/host.ts packages/transport/src/server.ts packages/transport/src/index.ts packages/transport/src/e2e.test.ts
git commit -m "feat(transport): add per-request reply channel to SessionHost.handle"
```

---

### Task 4: Transport — browser-safe `./client` subpath export

**Files:**
- Create: `packages/transport/src/client-entry.ts`
- Modify: `packages/transport/tsup.config.ts`
- Modify: `packages/transport/package.json`
- Test: `packages/transport/src/client-entry.test.ts`

Rationale: the package root (`index.ts`) re-exports `TransportServer`, which imports the Node-only `ws`. A browser bundle must import the client without pulling `ws`. This entry re-exports only the client + frame codecs (neither imports `ws`).

- [ ] **Step 1: Write the failing test**

Create `packages/transport/src/client-entry.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { TransportClient, encodeFrame, decodeDaemonFrame } from "./client-entry.js";

describe("client-entry (browser-safe surface)", () => {
  it("exports TransportClient and frame codecs", () => {
    expect(typeof TransportClient).toBe("function");
    expect(typeof encodeFrame).toBe("function");
    expect(typeof decodeDaemonFrame).toBe("function");
  });

  it("round-trips a daemon frame", () => {
    const frame = encodeFrame({ type: "session.list.result", sessions: [] });
    expect(decodeDaemonFrame(frame)).toEqual({ type: "session.list.result", sessions: [] });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/transport test`
Expected: FAIL — `./client-entry.js` does not exist.

- [ ] **Step 3: Create the entry and wire the build**

Create `packages/transport/src/client-entry.ts`:

```ts
export { encodeFrame, decodeClientFrame, decodeDaemonFrame } from "./frame.js";
export { TransportClient, type ClientSocket, type SocketFactory } from "./client.js";
```

Update `packages/transport/tsup.config.ts`:

```ts
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/client-entry.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
});
```

Update the `exports` map in `packages/transport/package.json`:

```json
  "exports": {
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" },
    "./client": { "types": "./dist/client-entry.d.ts", "import": "./dist/client-entry.js" }
  },
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/transport test && pnpm --filter @cadre/transport build`
Expected: PASS, and build emits `dist/client-entry.js` + `dist/client-entry.d.ts`.

- [ ] **Step 5: Commit**

```bash
git add packages/transport/src/client-entry.ts packages/transport/src/client-entry.test.ts packages/transport/tsup.config.ts packages/transport/package.json
git commit -m "feat(transport): add browser-safe ./client subpath export"
```

---

### Task 5: Daemon — bounded event buffer + replay on `Session`

**Files:**
- Modify: `packages/daemon/src/session.ts`
- Test: `packages/daemon/src/session.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/daemon/src/session.test.ts` (add imports `AsyncEventQueue` from `@cadre/adapter` and the vitest helpers if not present):

```ts
import { describe, it, expect } from "vitest";
import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import { AsyncEventQueue } from "@cadre/adapter";
import type { DaemonEventMsg, SessionEventMsg } from "@cadre/protocol";
import { Session } from "./session.js";

function fakeAgent(events: NormalizedEvent[]): { agent: AgentSession; queue: AsyncEventQueue<NormalizedEvent> } {
  const queue = new AsyncEventQueue<NormalizedEvent>();
  for (const e of events) queue.push(e);
  const agent: AgentSession = {
    events: queue,
    async send() {},
    async respondPermission() {},
    async stop() { queue.close(); },
  };
  return { agent, queue };
}

const flush = () => new Promise((r) => setTimeout(r, 10));

describe("Session replay buffer", () => {
  it("buffers emitted events and replays them in seq order from fromSeq", async () => {
    const { agent, queue } = fakeAgent([
      { kind: "assistant_text", data: { text: "a" } },
      { kind: "assistant_text", data: { text: "b" } },
    ]);
    const session = new Session("s-1", agent, () => {}, () => "T", { bufferLimit: 100 });
    session.begin();
    await flush();
    queue.close();
    await flush();

    const all = session.buffered(0);
    expect(all.map((e) => e.seq)).toEqual([0, 1, 2]); // status(0) + two texts
    expect(session.buffered(2).map((e) => e.seq)).toEqual([2]);
  });

  it("drops oldest events beyond bufferLimit", async () => {
    const events: NormalizedEvent[] = Array.from({ length: 5 }, (_v, i) => ({
      kind: "assistant_text",
      data: { text: String(i) },
    }));
    const { agent, queue } = fakeAgent(events);
    const session = new Session("s-1", agent, () => {}, () => "T", { bufferLimit: 3 });
    session.begin();
    await flush();
    queue.close();
    await flush();

    const buffered = session.buffered(0);
    expect(buffered).toHaveLength(3);
    // 6 events total (status + 5 texts), seqs 0..5; only last 3 kept: 3,4,5
    expect(buffered.map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it("invokes onClose with 'ended' when the agent stream completes", async () => {
    const { agent, queue } = fakeAgent([]);
    const closes: Array<{ id: string; status: string }> = [];
    const session = new Session("s-1", agent, () => {}, () => "T", {
      onClose: (id, status) => closes.push({ id, status }),
    });
    session.begin();
    queue.close();
    await flush();
    expect(closes).toEqual([{ id: "s-1", status: "ended" }]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test`
Expected: FAIL — `Session` constructor takes 4 args; `buffered` does not exist.

- [ ] **Step 3: Implement the buffer + onClose**

Replace `packages/daemon/src/session.ts` with:

```ts
import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import type { DaemonEventMsg, SessionEventMsg } from "@cadre/protocol";

type Emit = (event: DaemonEventMsg) => void;

export interface SessionOptions {
  bufferLimit?: number;
  onClose?: (sessionId: string, status: "ended" | "error") => void;
}

const DEFAULT_BUFFER_LIMIT = 1000;

/** Wraps one AgentSession: owns sessionId + monotonic seq, builds protocol session.events,
 * retains a bounded ring of emitted events for replay-on-attach. */
export class Session {
  private seq = 0;
  private pumping: Promise<void> | undefined;
  private readonly buffer: SessionEventMsg[] = [];
  private readonly bufferLimit: number;
  private readonly onClose?: (sessionId: string, status: "ended" | "error") => void;

  constructor(
    readonly sessionId: string,
    private readonly agent: AgentSession,
    private readonly emit: Emit,
    private readonly now: () => string,
    options: SessionOptions = {},
  ) {
    this.bufferLimit = options.bufferLimit ?? DEFAULT_BUFFER_LIMIT;
    this.onClose = options.onClose;
  }

  begin(): void {
    this.emitEvent("status", { phase: "spawned" });
    this.pumping = this.pump();
  }

  /** Buffered events with seq >= fromSeq, in seq order. */
  buffered(fromSeq = 0): SessionEventMsg[] {
    return this.buffer.filter((e) => e.seq >= fromSeq);
  }

  get lastSeq(): number {
    return this.seq - 1;
  }

  private async pump(): Promise<void> {
    let status: "ended" | "error" = "ended";
    try {
      for await (const ev of this.agent.events) {
        this.emitEvent(ev.kind, ev.data);
      }
    } catch (err) {
      status = "error";
      this.emitEvent("error", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      this.onClose?.(this.sessionId, status);
    }
  }

  private emitEvent(kind: NormalizedEvent["kind"], data: unknown): void {
    const event: SessionEventMsg = {
      type: "session.event",
      sessionId: this.sessionId,
      seq: this.seq++,
      ts: this.now(),
      event: { kind, data },
    };
    this.buffer.push(event);
    if (this.buffer.length > this.bufferLimit) this.buffer.shift();
    this.emit(event);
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
    await this.pumping;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/session.ts packages/daemon/src/session.test.ts
git commit -m "feat(cadred): add bounded replay buffer and onClose to Session"
```

---

### Task 6: Daemon — summaries, lifecycle events, list & attach handling

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.lifecycle.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/daemon/src/manager.lifecycle.test.ts`:

```ts
import type { DaemonEventMsg } from "@cadre/protocol";

function scriptedAdapter(scripted: NormalizedEvent[], id = "scripted") {
  const adapter: AgentAdapter = {
    id,
    vendor: "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      const queue = new AsyncEventQueue<NormalizedEvent>();
      for (const e of scripted) queue.push(e);
      queue.close();
      return { events: queue, async send() {}, async respondPermission() {}, async stop() {} };
    },
  };
  return adapter;
}

describe("SessionManager list / attach / lifecycle", () => {
  it("emits session.lifecycle created then ended", async () => {
    const registry = new AdapterRegistry();
    registry.register(scriptedAdapter([{ kind: "assistant_text", data: { text: "hi" } }]));
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "2026-06-08T10:00:00Z" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "scripted" } }, { reply: () => {} });
    await flush();

    const lifecycles = events.filter((e) => e.type === "session.lifecycle");
    expect(lifecycles.map((e) => (e as { change: string }).change)).toEqual(["created", "ended"]);
  });

  it("session.list replies with the current summaries to the requester only", async () => {
    const registry = new AdapterRegistry();
    registry.register(scriptedAdapter([], "scripted"));
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "2026-06-08T10:00:00Z" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "scripted" } }, { reply: () => {} });
    await flush();

    const replies: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.list" }, { reply: (e) => replies.push(e) });
    expect(replies).toHaveLength(1);
    const result = replies[0] as { type: string; sessions: Array<{ sessionId: string; vendor: string }> };
    expect(result.type).toBe("session.list.result");
    expect(result.sessions[0]).toMatchObject({ sessionId: "s-1", vendor: "claude", cwd: "/x", machineId: "m" });
  });

  it("session.attach replays buffered events to the requester only", async () => {
    const registry = new AdapterRegistry();
    registry.register(scriptedAdapter([{ kind: "assistant_text", data: { text: "hi" } }]));
    let id = 0;
    const mgr = new SessionManager({ registry, newId: () => `s-${++id}`, now: () => "2026-06-08T10:00:00Z" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "scripted" } }, { reply: () => {} });
    await flush();

    const replies: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, { reply: (e) => replies.push(e) });
    const kinds = replies
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.event" }> => e.type === "session.event")
      .map((e) => e.event.kind);
    expect(kinds).toContain("assistant_text");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test`
Expected: FAIL — no lifecycle events emitted; `session.list`/`session.attach` unhandled.

- [ ] **Step 3: Implement summaries, lifecycle, list & attach**

Edit `packages/daemon/src/manager.ts`:

Update the type imports at the top:

```ts
import type {
  ClientCommandMsg,
  DaemonEventMsg,
  SessionSummary,
  Vendor,
} from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
```

Add `cadred`'s dev dep on `@cadre/transport` (for the `ReplyContext` type) — see Step 3b.

Add a summaries map field next to `sessions`:

```ts
  private readonly summaries = new Map<string, SessionSummary>();
```

Change `handle` to accept and route the context:

```ts
  handle(command: ClientCommandMsg, ctx: ReplyContext): void {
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
      case "session.list":
        ctx.reply({ type: "session.list.result", sessions: [...this.summaries.values()] });
        return;
      case "session.attach":
        this.attach(command, ctx);
        return;
    }
  }
```

Add the `attach` method:

```ts
  private attach(
    command: Extract<ClientCommandMsg, { type: "session.attach" }>,
    ctx: ReplyContext,
  ): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      ctx.reply({
        type: "session.event",
        sessionId: command.sessionId,
        seq: 0,
        ts: this.now(),
        event: { kind: "error", data: { message: `unknown session ${command.sessionId}` } },
      });
      return;
    }
    for (const event of session.buffered(command.fromSeq)) ctx.reply(event);
  }
```

Update `startSession` to register a summary, emit `created`, wire `onClose`, and keep `lastSeq` current:

```ts
  private async startSession(
    sessionId: string,
    adapter: AgentAdapter,
    command: Extract<ClientCommandMsg, { type: "session.spawn" }>,
  ): Promise<void> {
    try {
      const agentSession = await adapter.start({ cwd: command.cwd, args: command.args });
      const summary: SessionSummary = {
        sessionId,
        machineId: command.machineId,
        vendor: command.vendor,
        cwd: command.cwd,
        status: "running",
        startedAt: this.now(),
        lastSeq: -1,
      };
      this.summaries.set(sessionId, summary);
      const session = new Session(
        sessionId,
        agentSession,
        (e) => {
          if (e.type === "session.event" && e.sessionId === sessionId) summary.lastSeq = e.seq;
          this.emit(e);
        },
        this.now,
        {
          onClose: (id, status) => {
            const s = this.summaries.get(id);
            if (s) {
              s.status = status;
              this.emit({ type: "session.lifecycle", sessionId: id, change: status, summary: { ...s } });
            }
          },
        },
      );
      this.sessions.set(sessionId, session);
      this.emit({ type: "session.lifecycle", sessionId, change: "created", summary: { ...summary } });
      session.begin();
    } catch (err) {
      this.emitError(sessionId, err instanceof Error ? err.message : String(err));
    }
  }
```

Note the `onClose` status values (`"ended" | "error"`) match the `session.lifecycle` `change` enum (`"created" | "ended" | "error"`), so they pass through directly.

- [ ] **Step 3b: Add the transport dev dependency for the type**

In `packages/daemon/package.json`, add to `devDependencies`:

```json
    "@cadre/transport": "workspace:*",
```

Then run `pnpm install` from the repo root so the workspace link resolves.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred test`
Expected: PASS. Also run `pnpm --filter cadred typecheck`.

- [ ] **Step 5: Run the CLI suite to confirm no regression**

The CLI's `startDaemon`/e2e drive `SessionManager` through the transport, which now passes `ctx`. Run: `pnpm --filter cadre test`
Expected: PASS (the transport now always supplies `ctx`; spawn/input/decision ignore it).

- [ ] **Step 6: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.lifecycle.test.ts packages/daemon/package.json pnpm-lock.yaml
git commit -m "feat(cadred): track summaries, emit lifecycle, handle session.list and attach"
```

---

## Part B — GUI package

### Task 7: Scaffold the `@cadre/client` package (Vite + React + Vitest)

**Files:**
- Modify: `packages/client/package.json`
- Create: `packages/client/tsconfig.json`, `packages/client/tsconfig.node.json`
- Create: `packages/client/vite.config.ts`
- Create: `packages/client/index.html`
- Create: `packages/client/src/main.tsx`, `packages/client/src/App.tsx`
- Test: `packages/client/src/smoke.test.ts`

- [ ] **Step 1: Write the failing test**

Create `packages/client/src/smoke.test.ts`:

```ts
import { describe, it, expect } from "vitest";

describe("client package smoke", () => {
  it("runs vitest", () => {
    expect(1 + 1).toBe(2);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test`
Expected: FAIL — no `test` script / vitest not installed yet.

- [ ] **Step 3: Fill in package config**

Replace `packages/client/package.json` with:

```json
{
  "name": "@cadre/client",
  "version": "0.0.0",
  "private": true,
  "description": "Desktop client (React + TypeScript in Tauri 2): machine/session lists, live transcript, send, approve. See DESIGN.md §4.4.",
  "license": "MIT",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "tsc -b && vite build",
    "test": "vitest run",
    "typecheck": "tsc --noEmit",
    "tauri": "tauri"
  },
  "dependencies": {
    "@cadre/protocol": "workspace:*",
    "@cadre/transport": "workspace:*",
    "react": "^18.3.0",
    "react-dom": "^18.3.0",
    "zustand": "^4.5.0"
  },
  "devDependencies": {
    "@testing-library/react": "^16.0.0",
    "@testing-library/dom": "^10.0.0",
    "@types/react": "^18.3.0",
    "@types/react-dom": "^18.3.0",
    "@vitejs/plugin-react": "^4.3.0",
    "jsdom": "^24.0.0",
    "typescript": "^5.4.0",
    "vite": "^5.4.0",
    "vitest": "^1.6.0"
  }
}
```

Create `packages/client/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "jsx": "react-jsx",
    "types": ["vitest/globals", "node"],
    "noEmit": true,
    "moduleResolution": "Bundler"
  },
  "include": ["src"]
}
```

Create `packages/client/vite.config.ts`:

```ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  test: {
    environment: "jsdom",
    globals: true,
  },
});
```

Create `packages/client/index.html`:

```html
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>CADRE</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

Create `packages/client/src/App.tsx`:

```tsx
export function App() {
  return <div>CADRE</div>;
}
```

Create `packages/client/src/main.tsx`:

```tsx
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
```

- [ ] **Step 4: Install and run**

Run: `pnpm install && pnpm --filter @cadre/client test`
Expected: PASS (smoke test green).

- [ ] **Step 5: Commit**

```bash
git add packages/client/package.json packages/client/tsconfig.json packages/client/vite.config.ts packages/client/index.html packages/client/src/main.tsx packages/client/src/App.tsx packages/client/src/smoke.test.ts pnpm-lock.yaml
git commit -m "feat(desktop): scaffold @cadre/client Vite + React + Vitest package"
```

---

### Task 8: GUI `engine/` wrapper over `TransportClient`

**Files:**
- Create: `packages/client/src/engine/engine.ts`
- Test: `packages/client/src/engine/engine.test.ts`

- [ ] **Step 1: Write the failing test**

Create `packages/client/src/engine/engine.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import type { ClientSocket } from "@cadre/transport/client";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { createEngine } from "./engine.js";

// A controllable fake socket implementing the transport's ClientSocket interface.
function makeFakeSocket() {
  const listeners: Record<string, Array<(ev: { data?: unknown }) => void>> = {};
  const sent: string[] = [];
  const socket: ClientSocket = {
    send: (d) => sent.push(d),
    close: () => fire("close", {}),
    addEventListener: (type, listener) => {
      (listeners[type] ??= []).push(listener);
    },
    readyState: 1,
  };
  function fire(type: string, ev: { data?: unknown }) {
    for (const l of listeners[type] ?? []) l(ev);
  }
  return { socket, sent, fire };
}

describe("createEngine", () => {
  it("connects, sends commands, and dispatches decoded events", async () => {
    const fake = makeFakeSocket();
    const engine = createEngine({ socketFactory: () => fake.socket });

    const got: DaemonEventMsg[] = [];
    engine.onEvent((e) => got.push(e));

    const connecting = engine.connect("ws://x");
    fake.fire("open", {});
    await connecting;
    expect(engine.status()).toBe("connected");

    const cmd: ClientCommandMsg = { type: "session.list" };
    engine.send(cmd);
    expect(fake.sent).toContain(JSON.stringify(cmd));

    fake.fire("message", { data: JSON.stringify({ type: "session.list.result", sessions: [] }) });
    expect(got).toEqual([{ type: "session.list.result", sessions: [] }]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test`
Expected: FAIL — `./engine.js` does not exist.

- [ ] **Step 3: Implement the engine**

Create `packages/client/src/engine/engine.ts`:

```ts
import { TransportClient, type SocketFactory } from "@cadre/transport/client";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

export type EngineStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface Engine {
  connect(url: string): Promise<void>;
  disconnect(): Promise<void>;
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  status(): EngineStatus;
}

export interface EngineOptions {
  socketFactory?: SocketFactory;
}

export function createEngine(options: EngineOptions = {}): Engine {
  let client: TransportClient | undefined;
  let state: EngineStatus = "disconnected";
  const handlers = new Set<(event: DaemonEventMsg) => void>();

  return {
    async connect(url) {
      state = "connecting";
      client = new TransportClient(url, options.socketFactory ? { socketFactory: options.socketFactory } : {});
      client.onEvent((event) => {
        for (const h of handlers) h(event);
      });
      try {
        await client.connect();
        state = "connected";
      } catch (err) {
        state = "disconnected";
        throw err;
      }
    },
    async disconnect() {
      await client?.close();
      client = undefined;
      state = "disconnected";
    },
    send(command) {
      client?.send(command);
    },
    onEvent(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    status() {
      return state;
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/engine/engine.ts packages/client/src/engine/engine.test.ts
git commit -m "feat(desktop): add engine wrapper over TransportClient"
```

---

### Task 9: Zustand `store/` with event routing and seq-dedupe

**Files:**
- Create: `packages/client/src/store/store.ts`
- Test: `packages/client/src/store/store.test.ts`

- [ ] **Step 1: Write the failing test**

Create `packages/client/src/store/store.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import type { DaemonEventMsg, SessionSummary } from "@cadre/protocol";
import { createSessionStore } from "./store.js";

const summary: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/x",
  status: "running",
  startedAt: "2026-06-08T10:00:00Z",
  lastSeq: -1,
};

function ev(seq: number, text: string): DaemonEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text } } };
}

describe("session store", () => {
  it("adds and removes sessions from lifecycle events", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    expect(store.getState().sessions.get("s-1")?.status).toBe("running");

    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "ended",
      summary: { ...summary, status: "ended" },
    });
    expect(store.getState().sessions.get("s-1")?.status).toBe("ended");
  });

  it("populates sessions from session.list.result", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });
    expect(store.getState().sessions.size).toBe(1);
  });

  it("appends transcript events ordered and deduped by seq", () => {
    const store = createSessionStore();
    store.getState().applyEvent(ev(0, "a"));
    store.getState().applyEvent(ev(1, "b"));
    store.getState().applyEvent(ev(1, "b-dup")); // duplicate seq ignored
    const transcript = store.getState().transcripts.get("s-1") ?? [];
    expect(transcript.map((e) => e.seq)).toEqual([0, 1]);
  });

  it("orders out-of-order replay by seq", () => {
    const store = createSessionStore();
    store.getState().applyEvent(ev(2, "c"));
    store.getState().applyEvent(ev(0, "a"));
    store.getState().applyEvent(ev(1, "b"));
    const transcript = store.getState().transcripts.get("s-1") ?? [];
    expect(transcript.map((e) => e.seq)).toEqual([0, 1, 2]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test`
Expected: FAIL — `./store.js` does not exist.

- [ ] **Step 3: Implement the store**

Create `packages/client/src/store/store.ts`:

```ts
import { createStore, type StoreApi } from "zustand/vanilla";
import type { DaemonEventMsg, SessionEventMsg, SessionSummary } from "@cadre/protocol";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

export interface SessionState {
  daemonUrl: string;
  userId: string;
  connection: ConnectionState;
  connectionError?: string;
  sessions: Map<string, SessionSummary>;
  transcripts: Map<string, SessionEventMsg[]>;
  activeSessionId?: string;

  setConnection(state: ConnectionState, error?: string): void;
  setActiveSession(sessionId: string | undefined): void;
  setDaemonUrl(url: string): void;
  setUserId(userId: string): void;
  applyEvent(event: DaemonEventMsg): void;
}

function insertBySeq(list: SessionEventMsg[], event: SessionEventMsg): SessionEventMsg[] {
  if (list.some((e) => e.seq === event.seq)) return list;
  const next = [...list, event];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

export function createSessionStore(): StoreApi<SessionState> {
  return createStore<SessionState>((set) => ({
    daemonUrl: "ws://127.0.0.1:7878",
    userId: `gui-${Math.random().toString(36).slice(2, 8)}`,
    connection: "disconnected",
    sessions: new Map(),
    transcripts: new Map(),
    activeSessionId: undefined,

    setConnection: (state, error) => set({ connection: state, connectionError: error }),
    setActiveSession: (sessionId) => set({ activeSessionId: sessionId }),
    setDaemonUrl: (url) => set({ daemonUrl: url }),
    setUserId: (userId) => set({ userId }),

    applyEvent: (event) =>
      set((prev) => {
        switch (event.type) {
          case "session.list.result": {
            const sessions = new Map<string, SessionSummary>();
            for (const s of event.sessions) sessions.set(s.sessionId, s);
            return { sessions };
          }
          case "session.lifecycle": {
            const sessions = new Map(prev.sessions);
            sessions.set(event.sessionId, event.summary);
            return { sessions };
          }
          case "session.event": {
            const transcripts = new Map(prev.transcripts);
            const current = transcripts.get(event.sessionId) ?? [];
            transcripts.set(event.sessionId, insertBySeq(current, event));
            return { transcripts };
          }
          default:
            return {};
        }
      }),
  }));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts
git commit -m "feat(desktop): add zustand store with seq-ordered transcript dedupe"
```

---

### Task 10: Wire the store to the engine + connection controller

**Files:**
- Create: `packages/client/src/store/controller.ts`
- Test: `packages/client/src/store/controller.test.ts`

This is the glue that subscribes the store to engine events and exposes the high-level actions (connect, spawn, attach, sendInput, decide) that components call. Keeping it separate from `store.ts` keeps the store a pure reducer.

- [ ] **Step 1: Write the failing test**

Create `packages/client/src/store/controller.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import type { Engine } from "../engine/engine.js";

function fakeEngine(): Engine & { sent: ClientCommandMsg[]; fire: (e: DaemonEventMsg) => void } {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  return {
    sent,
    async connect() {},
    async disconnect() {},
    send: (c) => sent.push(c),
    onEvent: (h) => { handlers.add(h); return () => handlers.delete(h); },
    status: () => "connected",
    fire: (e) => { for (const h of handlers) h(e); },
  };
}

describe("controller", () => {
  it("connect sends session.list and routes events into the store", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);

    await controller.connect();
    expect(engine.sent).toContainEqual({ type: "session.list" });

    engine.fire({ type: "session.list.result", sessions: [] });
    expect(store.getState().connection).toBe("connected");
  });

  it("spawn sends session.spawn with machineId 'gui'", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.spawn("claude", "/work");
    expect(engine.sent).toContainEqual({
      type: "session.spawn",
      machineId: "gui",
      vendor: "claude",
      cwd: "/work",
      args: {},
    });
  });

  it("openSession sets active and sends session.attach from 0", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.openSession("s-9");
    expect(store.getState().activeSessionId).toBe("s-9");
    expect(engine.sent).toContainEqual({ type: "session.attach", sessionId: "s-9", fromSeq: 0 });
  });

  it("sendInput uses the store userId and a unique clientMsgId", () => {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.sendInput("s-1", "hello");
    const cmd = engine.sent.find((c) => c.type === "session.input");
    expect(cmd).toMatchObject({ type: "session.input", sessionId: "s-1", userId: "tester", text: "hello" });
    expect((cmd as { clientMsgId: string }).clientMsgId.length).toBeGreaterThan(0);
  });

  it("decide sends a permission.decision", () => {
    const store = createSessionStore();
    store.getState().setUserId("tester");
    const engine = fakeEngine();
    const controller = createController(store, engine);
    controller.decide("s-1", "r-1", "allow");
    expect(engine.sent).toContainEqual({
      type: "permission.decision",
      sessionId: "s-1",
      requestId: "r-1",
      userId: "tester",
      decision: "allow",
      scope: "once",
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test`
Expected: FAIL — `./controller.js` does not exist.

- [ ] **Step 3: Implement the controller**

Create `packages/client/src/store/controller.ts`:

```ts
import type { StoreApi } from "zustand/vanilla";
import type { Vendor } from "@cadre/protocol";
import type { Engine } from "../engine/engine.js";
import type { SessionState } from "./store.js";

export interface Controller {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  spawn(vendor: Vendor, cwd: string): void;
  openSession(sessionId: string): void;
  sendInput(sessionId: string, text: string): void;
  decide(sessionId: string, requestId: string, decision: "allow" | "deny"): void;
}

export function createController(store: StoreApi<SessionState>, engine: Engine): Controller {
  let msgCounter = 0;
  engine.onEvent((event) => store.getState().applyEvent(event));

  return {
    async connect() {
      const { daemonUrl, setConnection } = store.getState();
      setConnection("connecting");
      try {
        await engine.connect(daemonUrl);
        setConnection("connected");
        engine.send({ type: "session.list" });
      } catch (err) {
        setConnection("error", err instanceof Error ? err.message : String(err));
      }
    },
    async disconnect() {
      await engine.disconnect();
      store.getState().setConnection("disconnected");
    },
    spawn(vendor, cwd) {
      engine.send({ type: "session.spawn", machineId: "gui", vendor, cwd, args: {} });
    },
    openSession(sessionId) {
      store.getState().setActiveSession(sessionId);
      engine.send({ type: "session.attach", sessionId, fromSeq: 0 });
    },
    sendInput(sessionId, text) {
      const { userId } = store.getState();
      engine.send({ type: "session.input", sessionId, userId, text, clientMsgId: `${userId}-${++msgCounter}` });
    },
    decide(sessionId, requestId, decision) {
      const { userId } = store.getState();
      engine.send({ type: "permission.decision", sessionId, requestId, userId, decision, scope: "once" });
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/controller.ts packages/client/src/store/controller.test.ts
git commit -m "feat(desktop): add controller wiring store actions to the engine"
```

---

### Task 11: React components (layout A) + App composition

**Files:**
- Create: `packages/client/src/components/TranscriptView.tsx`
- Create: `packages/client/src/components/PermissionPrompt.tsx`
- Create: `packages/client/src/components/MessageInput.tsx`
- Create: `packages/client/src/components/SessionSidebar.tsx`
- Create: `packages/client/src/components/ConnectionBar.tsx`
- Create: `packages/client/src/react/context.tsx`
- Modify: `packages/client/src/App.tsx`
- Test: `packages/client/src/components/components.test.tsx`

- [ ] **Step 1: Write the failing test**

Create `packages/client/src/components/components.test.tsx`:

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { TranscriptView } from "./TranscriptView.js";
import { PermissionPrompt } from "./PermissionPrompt.js";
import { MessageInput } from "./MessageInput.js";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind, data } };
}

describe("TranscriptView", () => {
  it("renders assistant text and tool calls by kind", () => {
    render(
      <TranscriptView
        events={[
          evt(0, "assistant_text", { text: "hello world" }),
          evt(1, "tool_call", { name: "Bash" }),
        ]}
      />,
    );
    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.getByText(/Bash/)).toBeDefined();
  });
});

describe("PermissionPrompt", () => {
  it("fires onDecide with allow/deny", () => {
    const onDecide = vi.fn();
    render(<PermissionPrompt requestId="r-1" tool="Bash" onDecide={onDecide} />);
    fireEvent.click(screen.getByText("Allow"));
    expect(onDecide).toHaveBeenCalledWith("r-1", "allow");
    fireEvent.click(screen.getByText("Deny"));
    expect(onDecide).toHaveBeenCalledWith("r-1", "deny");
  });
});

describe("MessageInput", () => {
  it("submits trimmed text and clears", () => {
    const onSend = vi.fn();
    render(<MessageInput onSend={onSend} disabled={false} />);
    const box = screen.getByPlaceholderText<HTMLInputElement>("Type a message…");
    fireEvent.change(box, { target: { value: "  hi  " } });
    fireEvent.submit(box.closest("form")!);
    expect(onSend).toHaveBeenCalledWith("hi");
    expect(box.value).toBe("");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test`
Expected: FAIL — component modules do not exist.

- [ ] **Step 3: Implement the components**

Create `packages/client/src/components/TranscriptView.tsx`:

```tsx
import type { SessionEventMsg } from "@cadre/protocol";

function lineFor(event: SessionEventMsg): string {
  const { kind, data } = event.event;
  const d = (data ?? {}) as Record<string, unknown>;
  switch (kind) {
    case "assistant_text":
      return String(d.text ?? "");
    case "tool_call":
      return `⚙ ${String(d.name ?? "tool")}`;
    case "tool_result":
      return `✓ ${String(d.toolCallId ?? "result")}`;
    case "status":
      return `· ${String(d.phase ?? "status")}`;
    case "error":
      return `✖ ${String(d.message ?? "error")}`;
    default:
      return kind;
  }
}

export function TranscriptView({ events }: { events: SessionEventMsg[] }) {
  return (
    <div className="transcript">
      {events.map((e) => (
        <div key={e.seq} className={`line line-${e.event.kind}`}>
          {lineFor(e)}
        </div>
      ))}
    </div>
  );
}
```

Create `packages/client/src/components/PermissionPrompt.tsx`:

```tsx
export function PermissionPrompt({
  requestId,
  tool,
  onDecide,
}: {
  requestId: string;
  tool: string;
  onDecide: (requestId: string, decision: "allow" | "deny") => void;
}) {
  return (
    <div className="permission-prompt">
      <span>Permission requested: {tool}</span>
      <button onClick={() => onDecide(requestId, "allow")}>Allow</button>
      <button onClick={() => onDecide(requestId, "deny")}>Deny</button>
    </div>
  );
}
```

Create `packages/client/src/components/MessageInput.tsx`:

```tsx
import { useState } from "react";

export function MessageInput({ onSend, disabled }: { onSend: (text: string) => void; disabled: boolean }) {
  const [text, setText] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed = text.trim();
        if (!trimmed) return;
        onSend(trimmed);
        setText("");
      }}
    >
      <input
        placeholder="Type a message…"
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
      />
    </form>
  );
}
```

Create `packages/client/src/react/context.tsx` (shares the store + controller via React context):

```tsx
import { createContext, useContext, useSyncExternalStore } from "react";
import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import type { Controller } from "../store/controller.js";

interface AppContextValue {
  store: StoreApi<SessionState>;
  controller: Controller;
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

export function AppProvider({
  value,
  children,
}: {
  value: AppContextValue;
  children: React.ReactNode;
}) {
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useController(): Controller {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("AppProvider missing");
  return ctx.controller;
}

export function useSessionState<T>(selector: (s: SessionState) => T): T {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("AppProvider missing");
  return useSyncExternalStore(ctx.store.subscribe, () => selector(ctx.store.getState()));
}
```

Create `packages/client/src/components/ConnectionBar.tsx`:

```tsx
import { useController, useSessionState } from "../react/context.js";

export function ConnectionBar() {
  const controller = useController();
  const connection = useSessionState((s) => s.connection);
  const error = useSessionState((s) => s.connectionError);
  const url = useSessionState((s) => s.daemonUrl);

  return (
    <div className="connection-bar">
      <span className={`status status-${connection}`}>●</span>
      <span>{url}</span>
      {connection === "connected" ? (
        <button onClick={() => void controller.disconnect()}>Disconnect</button>
      ) : (
        <button onClick={() => void controller.connect()}>Connect</button>
      )}
      {error ? <span className="error">{error}</span> : null}
    </div>
  );
}
```

Create `packages/client/src/components/SessionSidebar.tsx`:

```tsx
import { useController, useSessionState } from "../react/context.js";

export function SessionSidebar() {
  const controller = useController();
  const sessions = useSessionState((s) => [...s.sessions.values()]);
  const active = useSessionState((s) => s.activeSessionId);

  return (
    <div className="sidebar">
      <div className="sidebar-actions">
        <button onClick={() => controller.spawn("claude", ".")}>+ Spawn claude</button>
        <button onClick={() => controller.spawn("codex", ".")}>+ Spawn codex</button>
      </div>
      <ul>
        {sessions.map((s) => (
          <li
            key={s.sessionId}
            className={s.sessionId === active ? "active" : ""}
            onClick={() => controller.openSession(s.sessionId)}
          >
            <span className={`dot status-${s.status}`}>●</span> {s.vendor} · {s.cwd}
          </li>
        ))}
      </ul>
    </div>
  );
}
```

Replace `packages/client/src/App.tsx`:

```tsx
import { ConnectionBar } from "./components/ConnectionBar.js";
import { SessionSidebar } from "./components/SessionSidebar.js";
import { TranscriptView } from "./components/TranscriptView.js";
import { PermissionPrompt } from "./components/PermissionPrompt.js";
import { MessageInput } from "./components/MessageInput.js";
import { useController, useSessionState } from "./react/context.js";

export function App() {
  const controller = useController();
  const active = useSessionState((s) => s.activeSessionId);
  const events = useSessionState((s) => (s.activeSessionId ? s.transcripts.get(s.activeSessionId) ?? [] : []));
  const status = useSessionState((s) =>
    s.activeSessionId ? s.sessions.get(s.activeSessionId)?.status : undefined,
  );

  const pending = events.find((e) => e.event.kind === "permission_request");
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };

  return (
    <div className="app">
      <ConnectionBar />
      <div className="body">
        <SessionSidebar />
        <main>
          <TranscriptView events={events} />
          {active && pending?.event.kind === "permission_request" ? (
            <PermissionPrompt
              requestId={String(pendingData.requestId ?? "")}
              tool={String(pendingData.tool ?? "tool")}
              onDecide={(rid, decision) => controller.decide(active, rid, decision)}
            />
          ) : null}
          <MessageInput
            disabled={!active || status !== "running"}
            onSend={(text) => active && controller.sendInput(active, text)}
          />
        </main>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test`
Expected: PASS. Also run `pnpm --filter @cadre/client typecheck`.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components packages/client/src/react packages/client/src/App.tsx packages/client/src/components/components.test.tsx
git commit -m "feat(desktop): add layout-A components and app composition"
```

---

### Task 12: Wire `main.tsx` with real engine, store, controller

**Files:**
- Modify: `packages/client/src/main.tsx`
- Create: `packages/client/src/styles.css`

- [ ] **Step 1: Implement the composition root**

Replace `packages/client/src/main.tsx`:

```tsx
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import "./styles.css";

const store = createSessionStore();
const engine = createEngine();
const controller = createController(store, engine);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppProvider value={{ store, controller }}>
      <App />
    </AppProvider>
  </React.StrictMode>,
);
```

Create `packages/client/src/styles.css`:

```css
body { margin: 0; font-family: system-ui, sans-serif; }
.app { display: flex; flex-direction: column; height: 100vh; }
.connection-bar { display: flex; gap: 8px; align-items: center; padding: 8px; border-bottom: 1px solid #ddd; }
.body { display: flex; flex: 1; min-height: 0; }
.sidebar { width: 220px; border-right: 1px solid #ddd; padding: 8px; overflow-y: auto; }
.sidebar ul { list-style: none; padding: 0; margin: 8px 0; }
.sidebar li { padding: 6px; cursor: pointer; border-radius: 4px; }
.sidebar li.active { background: #e8ecff; }
main { flex: 1; display: flex; flex-direction: column; min-width: 0; padding: 8px; }
.transcript { flex: 1; overflow-y: auto; font-family: ui-monospace, monospace; white-space: pre-wrap; }
.line-error { color: #c00; }
.permission-prompt { display: flex; gap: 8px; align-items: center; padding: 8px; background: #fff7e0; }
.status-connected { color: #1a8; } .status-error { color: #c00; } .status-disconnected { color: #999; }
form input { width: 100%; padding: 8px; box-sizing: border-box; }
```

- [ ] **Step 2: Verify it builds and type-checks**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client build`
Expected: PASS — `vite build` produces `dist/` with no `ws` import errors (the GUI imports `@cadre/transport/client`, not the package root).

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/main.tsx packages/client/src/styles.css
git commit -m "feat(desktop): wire main composition root and base styles"
```

---

### Task 13: GUI end-to-end test against a real in-process daemon

**Files:**
- Test: `packages/client/src/e2e.test.ts`
- Modify: `packages/client/package.json` (add dev deps `cadred`, `@cadre/adapter`)
- Modify: `packages/client/vite.config.ts` (per-file environment override)

This proves the full loop — spawn → lifecycle → attach/replay → input → approve — through the GUI's engine + store + controller against a real `TransportServer`. It runs in the Node environment (Node 22 provides a global `WebSocket`, so `createEngine()` connects with no factory override).

- [ ] **Step 1: Add deps and a node-environment override**

In `packages/client/package.json` `devDependencies`, add:

```json
    "cadred": "workspace:*",
    "@cadre/adapter": "workspace:*",
```

Run `pnpm install`.

In `packages/client/vite.config.ts`, add an `environmentMatchGlobs` entry so the e2e test runs under Node, not jsdom:

```ts
  test: {
    environment: "jsdom",
    globals: true,
    environmentMatchGlobs: [["**/e2e.test.ts", "node"]],
  },
```

- [ ] **Step 2: Write the e2e test**

Create `packages/client/src/e2e.test.ts`:

```ts
import { describe, it, expect, afterEach } from "vitest";
import { AdapterRegistry, SessionManager } from "cadred";
import { FakeAdapter } from "@cadre/adapter";
import { TransportServer } from "@cadre/transport";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";

async function waitFor(cond: () => boolean, ms = 1500): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

let server: TransportServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

describe("GUI end-to-end through a real daemon", () => {
  it("spawns, replays on attach, sends input, and approves", async () => {
    const fake = new FakeAdapter({
      scripted: [
        { kind: "assistant_text", data: { text: "pong" } },
        { kind: "permission_request", data: { requestId: "r-1", tool: "Bash", input: {} } },
      ],
    });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const manager = new SessionManager({ registry });
    server = new TransportServer(manager);
    await server.start();

    const store = createSessionStore();
    store.getState().setDaemonUrl(`ws://127.0.0.1:${server.port}`);
    const engine = createEngine();
    const controller = createController(store, engine);

    await controller.connect();
    controller.spawn("claude", ".");

    // lifecycle created → exactly one session appears
    await waitFor(() => store.getState().sessions.size === 1);
    const sessionId = [...store.getState().sessions.keys()][0];

    // attach + replay populates the transcript with the scripted assistant text
    controller.openSession(sessionId);
    await waitFor(() =>
      (store.getState().transcripts.get(sessionId) ?? []).some(
        (e) => e.event.kind === "assistant_text",
      ),
    );

    // approve the pending permission request
    controller.decide(sessionId, "r-1", "allow");
    await waitFor(() => fake.decisions.length === 1);
    expect(fake.decisions[0]).toEqual({ requestId: "r-1", decision: "allow", scope: "once" });

    // send input reaches the adapter
    controller.sendInput(sessionId, "hello");
    await waitFor(() => fake.sent.includes("hello"));
    expect(fake.sent).toContain("hello");

    await engine.disconnect();
  });
});
```

- [ ] **Step 3: Run the e2e test**

Run: `pnpm --filter @cadre/client test`
Expected: PASS (all GUI tests, including the new e2e, green).

- [ ] **Step 4: Commit**

```bash
git add packages/client/package.json packages/client/vite.config.ts packages/client/src/e2e.test.ts pnpm-lock.yaml
git commit -m "test(desktop): add GUI end-to-end test against a real in-process daemon"
```

---

### Task 14: Tauri 2 shell + settings persistence

**Files:**
- Create: `packages/client/src-tauri/tauri.conf.json`
- Create: `packages/client/src-tauri/Cargo.toml`
- Create: `packages/client/src-tauri/src/main.rs`
- Create: `packages/client/src-tauri/build.rs`
- Modify: `packages/client/src/store/store.ts` (load/persist daemonUrl + userId via localStorage)

The Rust shell is intentionally minimal: it loads the Vite dev server (dev) or bundled assets (prod) and opens one window. Settings persist client-side via `localStorage` (no Rust commands needed), keeping the thin-client boundary.

- [ ] **Step 1: Add localStorage persistence to the store**

In `packages/client/src/store/store.ts`, replace the initial `daemonUrl`/`userId` literals and add persistence on set. At the top of the file add:

```ts
const STORAGE_KEY = "cadre.settings";

function loadSettings(): { daemonUrl: string; userId: string } {
  const fallback = { daemonUrl: "ws://127.0.0.1:7878", userId: `gui-${Math.random().toString(36).slice(2, 8)}` };
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    return { ...fallback, ...(JSON.parse(raw) as Partial<typeof fallback>) };
  } catch {
    return fallback;
  }
}

function saveSettings(s: { daemonUrl: string; userId: string }): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* ignore quota / disabled storage */
  }
}
```

Change the store factory's initial values and the two setters:

```ts
  const initial = loadSettings();
  return createStore<SessionState>((set, get) => ({
    daemonUrl: initial.daemonUrl,
    userId: initial.userId,
    // ...rest unchanged...
    setDaemonUrl: (url) => { set({ daemonUrl: url }); saveSettings({ daemonUrl: url, userId: get().userId }); },
    setUserId: (userId) => { set({ userId }); saveSettings({ daemonUrl: get().daemonUrl, userId }); },
```

(Adjust the `createStore` callback signature to `(set, get) =>` — `get` is the second argument zustand provides.)

Re-run `pnpm --filter @cadre/client test` to confirm the store tests still pass (jsdom provides `localStorage`).

- [ ] **Step 2: Create the Tauri config**

Create `packages/client/src-tauri/tauri.conf.json`:

```json
{
  "$schema": "https://schema.tauri.app/config/2",
  "productName": "CADRE",
  "version": "0.0.0",
  "identifier": "dev.cadre.desktop",
  "build": {
    "frontendDist": "../dist",
    "devUrl": "http://localhost:1420",
    "beforeDevCommand": "pnpm --filter @cadre/client dev",
    "beforeBuildCommand": "pnpm --filter @cadre/client build"
  },
  "app": {
    "windows": [{ "title": "CADRE", "width": 1100, "height": 720 }],
    "security": { "csp": null }
  },
  "bundle": { "active": true, "targets": "all" }
}
```

Create `packages/client/src-tauri/Cargo.toml`:

```toml
[package]
name = "cadre-desktop"
version = "0.0.0"
edition = "2021"

[build-dependencies]
tauri-build = { version = "2", features = [] }

[dependencies]
tauri = { version = "2", features = [] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"

[[bin]]
name = "cadre-desktop"
path = "src/main.rs"
```

Create `packages/client/src-tauri/build.rs`:

```rust
fn main() {
    tauri_build::build()
}
```

Create `packages/client/src-tauri/src/main.rs`:

```rust
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running CADRE");
}
```

Add the Tauri CLI to `packages/client/package.json` `devDependencies`:

```json
    "@tauri-apps/cli": "^2.0.0",
```

Run `pnpm install`.

- [ ] **Step 3: Verify build/typecheck (no Rust toolchain needed for the web build)**

Run: `pnpm --filter @cadre/client build && pnpm --filter @cadre/client test`
Expected: PASS. (Compiling the Rust shell with `pnpm --filter @cadre/client tauri build` requires the Rust toolchain and is part of manual verification, not CI.)

- [ ] **Step 4: Commit**

```bash
git add packages/client/src-tauri packages/client/src/store/store.ts packages/client/package.json pnpm-lock.yaml
git commit -m "feat(desktop): add minimal Tauri 2 shell and localStorage settings"
```

---

### Task 15: Full verification + manual smoke test

**Files:** none (verification only)

- [ ] **Step 1: Run the whole workspace test + typecheck suite**

Run: `pnpm -r test && pnpm -r typecheck && pnpm -r build`
Expected: every package green; transport emits both `dist/index.js` and `dist/client-entry.js`; client `vite build` succeeds.

- [ ] **Step 2: Manual smoke test (requires Rust toolchain + a real agent CLI)**

```bash
# Terminal 1 — start the daemon
pnpm --filter cadre build && node packages/cli/dist/bin.js up

# Terminal 2 — launch the GUI
pnpm --filter @cadre/client tauri dev
```

In the window: Connect → click "+ Spawn claude" → confirm the session appears in the sidebar, the transcript streams, a permission prompt renders inline with Allow/Deny, and typing in the input box drives the agent. Reconnect (Disconnect → Connect) and confirm the sidebar repopulates and re-attaching rebuilds the transcript.

Report observations explicitly; do not claim UI success without running this step. If the Rust toolchain is unavailable, state that the Rust shell could not be compiled/launched and that verification was limited to the automated tests + `vite build`.

- [ ] **Step 3: Final commit (if any verification fixes were needed)**

```bash
git add -A
git commit -m "chore(desktop): verification fixes for Phase 1b GUI"
```

---

## Self-review notes

- **Spec coverage:** protocol additions (Tasks 1–2) ✓; transport reply channel + browser-safe export (Tasks 3–4) ✓; daemon buffer/lifecycle/list/attach (Tasks 5–6) ✓; engine wrapper (Task 8) ✓; store with seq-dedupe (Task 9) ✓; controller actions incl. reconnect→list+attach-from-0 (Tasks 10, 13) ✓; layout-A components incl. inline permission prompt + identity setting (Tasks 11–12, 14) ✓; error handling surfaced via ConnectionBar/`error` lines (Tasks 10–11) ✓; all test tiers (unit, data-layer, component, e2e, manual) ✓.
- **Type consistency:** `SessionSummary` fields (`sessionId`, `machineId`, `vendor`, `cwd`, `status`, `startedAt`, `lastSeq`) are identical across protocol (Task 2), daemon (Task 6), and store (Task 9). `ReplyContext.reply` is used identically in transport (Task 3) and daemon (Task 6). `createEngine` / `Engine`, `createSessionStore` / `SessionState`, `createController` / `Controller` signatures match between definition and consumer tasks.
- **Reconnect:** controller re-sends `session.list` on every `connect()`, and the active session is re-attached from `fromSeq: 0` when re-opened; `insertBySeq` dedupe makes replay idempotent.
- **No-`ws`-in-browser:** the GUI imports `@cadre/transport/client` (Task 4) exclusively; the package root (with `ws`) is only used in the Node e2e test (Task 13).
