# Phase 3a — Identity + Presence + Attribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add multi-human identity, per-session presence, and message attribution to CADRE — additively, over the existing local WebSocket transport, with no new authentication.

**Architecture:** Clients send `client.hello { userId, name }` on connect; the transport maps each socket → identity and exposes it (plus a stable `connectionId`) on `ReplyContext`, and notifies the daemon on disconnect. The daemon tracks per-connection session attachments, emits an ephemeral `presence` event (viewers de-duped by `userId`) on every change, and emits a seq'd `user_message` event (which rides the existing replay buffer) before forwarding **raw text** to the agent. Events keep broadcasting to all sockets; clients filter by `sessionId`.

**Tech Stack:** TypeScript, Zod (protocol schemas), `ws` (transport), Zustand (client store), React (client UI), Vitest (tests), pnpm workspaces.

**Spec:** `docs/superpowers/specs/2026-06-09-phase3a-identity-presence-attribution-design.md`

---

## File Structure

- `packages/protocol/src/primitives.ts` — add `DisplayName`.
- `packages/protocol/src/commands.ts` — add `ClientHello`, `SessionDetach`; extend `ClientCommand` union.
- `packages/protocol/src/events.ts` — add `user_message` to `EventKind`; add `Viewer`, `UserMessageData`, `Presence`; extend `DaemonEvent` union.
- `packages/protocol/src/multihuman.test.ts` — new; schema tests.
- `packages/transport/src/host.ts` — `ReplyContext` gains `connectionId` + `identity`; add `CallerIdentity`; `SessionHost` gains optional `onDisconnect`.
- `packages/transport/src/server.ts` — assign `connectionId` per socket; intercept `client.hello`; notify `onDisconnect` on close.
- `packages/transport/src/e2e.test.ts` — add identity + disconnect test.
- `packages/daemon/src/session.ts` — add `emitUserMessage`.
- `packages/daemon/src/session.test.ts` — add `emitUserMessage` test.
- `packages/daemon/src/manager.ts` — connection registry; presence compute/emit; attribution on input; `session.detach`; `onDisconnect`.
- `packages/daemon/src/manager.presence.test.ts` — new; presence + attribution tests.
- `packages/client/src/store/store.ts` — add `name`, `setName`, `presence` map, `presence` applyEvent case.
- `packages/client/src/store/store.test.ts` — add presence + name tests.
- `packages/client/src/store/controller.ts` — send `client.hello` on connect; add `attach`/`detach`.
- `packages/client/src/components/SessionPanel.tsx` — attach/detach lifecycle effect; presence bar.
- `packages/client/src/components/TranscriptView.tsx` — render `user_message` with sender name.
- `packages/client/src/multihuman.e2e.test.ts` — new; two-client presence + attribution e2e.
- `packages/cli/src/cli.ts` — parse `--name`; add `name` to `CliIo`.
- `packages/cli/src/session-client.ts` — send `client.hello` before spawn.
- `packages/cli/src/bin.ts` — default `name` to OS username.

---

## Task 1: Protocol — identity, detach, presence, user_message schemas

**Files:**
- Modify: `packages/protocol/src/primitives.ts`
- Modify: `packages/protocol/src/commands.ts`
- Modify: `packages/protocol/src/events.ts`
- Test: `packages/protocol/src/multihuman.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `packages/protocol/src/multihuman.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import {
  ClientCommand,
  DaemonEvent,
  EventKind,
  ClientHello,
  SessionDetach,
  Presence,
  UserMessageData,
  Viewer,
} from "./index.js";

describe("phase 3a schemas", () => {
  it("EventKind includes user_message", () => {
    expect(EventKind.options).toContain("user_message");
  });

  it("parses client.hello and accepts it in the command union", () => {
    const hello = { type: "client.hello", userId: "u-1", name: "Alice" };
    expect(ClientHello.parse(hello)).toEqual(hello);
    expect(ClientCommand.parse(hello)).toEqual(hello);
  });

  it("parses session.detach and accepts it in the command union", () => {
    const detach = { type: "session.detach", sessionId: "s-1" };
    expect(SessionDetach.parse(detach)).toEqual(detach);
    expect(ClientCommand.parse(detach)).toEqual(detach);
  });

  it("parses presence and accepts it in the event union", () => {
    const presence = {
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Alice" }],
    };
    expect(Presence.parse(presence)).toEqual(presence);
    expect(DaemonEvent.parse(presence)).toEqual(presence);
  });

  it("validates Viewer and UserMessageData shapes", () => {
    expect(Viewer.parse({ userId: "u-1", name: "Alice" })).toEqual({ userId: "u-1", name: "Alice" });
    const um = { userId: "u-1", name: "Alice", text: "hi" };
    expect(UserMessageData.parse(um)).toEqual(um);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol exec vitest run src/multihuman.test.ts`
Expected: FAIL — `ClientHello`, `SessionDetach`, `Presence`, `UserMessageData`, `Viewer` are not exported; `user_message` not in `EventKind`.

- [ ] **Step 3a: Add `DisplayName` primitive**

In `packages/protocol/src/primitives.ts`, after the `ClientMsgId` line, add:

```ts
export const DisplayName = z.string().min(1);
```

- [ ] **Step 3b: Add the new commands**

In `packages/protocol/src/commands.ts`, update the primitives import to include `DisplayName`:

```ts
import {
  Vendor,
  SessionId,
  UserId,
  MachineId,
  RequestId,
  ClientMsgId,
  DisplayName,
} from "./primitives.js";
```

Add these two schemas (place them before the `ClientCommand` union):

```ts
export const ClientHello = z.object({
  type: z.literal("client.hello"),
  userId: UserId,
  name: DisplayName,
});
export type ClientHelloMsg = z.infer<typeof ClientHello>;

export const SessionDetach = z.object({
  type: z.literal("session.detach"),
  sessionId: SessionId,
});
export type SessionDetachMsg = z.infer<typeof SessionDetach>;
```

Extend the union to include them:

```ts
export const ClientCommand = z.discriminatedUnion("type", [
  SessionSpawn,
  SessionInput,
  PermissionDecision,
  SessionList,
  SessionAttach,
  SessionTakeover,
  ClientHello,
  SessionDetach,
]);
export type ClientCommandMsg = z.infer<typeof ClientCommand>;
```

- [ ] **Step 3c: Add the new event kind, Viewer, UserMessageData, Presence**

In `packages/protocol/src/events.ts`, update the import:

```ts
import { SessionId, MachineId, Timestamp, Vendor, UserId, DisplayName } from "./primitives.js";
```

Add `"user_message"` to the `EventKind` enum:

```ts
export const EventKind = z.enum([
  "assistant_text",
  "tool_call",
  "tool_result",
  "permission_request",
  "status",
  "error",
  "transcript_line",
  "user_message",
]);
export type EventKind = z.infer<typeof EventKind>;
```

Add these schemas (place after `SessionEvent`):

```ts
export const Viewer = z.object({
  userId: UserId,
  name: DisplayName,
});
export type Viewer = z.infer<typeof Viewer>;

export const UserMessageData = z.object({
  userId: UserId,
  name: DisplayName,
  text: z.string(),
});
export type UserMessageData = z.infer<typeof UserMessageData>;

export const Presence = z.object({
  type: z.literal("presence"),
  sessionId: SessionId,
  viewers: z.array(Viewer),
});
export type PresenceMsg = z.infer<typeof Presence>;
```

Extend the `DaemonEvent` union to include `Presence`:

```ts
export const DaemonEvent = z.discriminatedUnion("type", [
  SessionEvent,
  SessionListResult,
  SessionLifecycle,
  Presence,
]);
export type DaemonEventMsg = z.infer<typeof DaemonEvent>;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol exec vitest run src/multihuman.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Typecheck the package**

Run: `pnpm --filter @cadre/protocol typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/src/primitives.ts packages/protocol/src/commands.ts packages/protocol/src/events.ts packages/protocol/src/multihuman.test.ts
git commit -m "feat(protocol): add client.hello, session.detach, presence, user_message schemas"
```

---

## Task 2: Transport — connection identity + disconnect notification

**Files:**
- Modify: `packages/transport/src/host.ts`
- Modify: `packages/transport/src/server.ts`
- Test: `packages/transport/src/e2e.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/transport/src/e2e.test.ts`:

```ts
describe("transport identity + disconnect", () => {
  it("exposes client.hello identity on ctx and notifies onDisconnect on close", async () => {
    const seen: { identity?: { userId: string; name: string }; connectionId?: string } = {};
    const disconnects: string[] = [];
    const host: SessionHost = {
      handle(command: ClientCommandMsg, ctx: ReplyContext) {
        if (command.type === "session.list") {
          seen.identity = ctx.identity;
          seen.connectionId = ctx.connectionId;
          ctx.reply({ type: "session.list.result", sessions: [] });
        }
      },
      onEvent() {
        return () => {};
      },
      onDisconnect(id: string) {
        disconnects.push(id);
      },
    };
    server = new TransportServer(host);
    await server.start();

    const a = new TransportClient(`ws://127.0.0.1:${server.port}`);
    clients.push(a);
    await a.connect();

    const got: DaemonEventMsg[] = [];
    a.onEvent((e) => got.push(e));

    a.send({ type: "client.hello", userId: "u-1", name: "Alice" });
    a.send({ type: "session.list" });
    await waitFor(() => got.length === 1);

    expect(seen.identity).toEqual({ userId: "u-1", name: "Alice" });
    expect(seen.connectionId).toBeTypeOf("string");

    await a.close();
    await waitFor(() => disconnects.length === 1);
    expect(disconnects[0]).toBe(seen.connectionId);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/transport exec vitest run src/e2e.test.ts`
Expected: FAIL — `ctx.identity` / `ctx.connectionId` undefined and `onDisconnect` never called (the server doesn't intercept `client.hello`, assign a connectionId, or notify disconnect yet).

- [ ] **Step 3a: Extend the host contract**

Replace the entire contents of `packages/transport/src/host.ts`:

```ts
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/** Identity a connection asserts via client.hello. Unauthenticated in Phase 3a. */
export interface CallerIdentity {
  userId: string;
  name: string;
}

/** Per-request channel + caller context for the originating connection only. */
export interface ReplyContext {
  /** Stable id for the originating connection (socket), for presence/attachment tracking. */
  connectionId: string;
  /** Identity asserted via client.hello, if the connection has sent one. */
  identity?: CallerIdentity;
  reply(event: DaemonEventMsg): void;
}

/** Minimal structural interface the transport server bridges (cadred's SessionManager satisfies it). */
export interface SessionHost {
  handle(command: ClientCommandMsg, ctx: ReplyContext): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  /** Called when a connection closes, so the host can drop its attachments/presence. */
  onDisconnect?(connectionId: string): void;
}
```

- [ ] **Step 3b: Assign connectionId, intercept client.hello, notify disconnect**

In `packages/transport/src/server.ts`, update the imports at the top:

```ts
import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { decodeClientFrame, encodeFrame } from "./frame.js";
import type { SessionHost, ReplyContext } from "./host.js";
import type { DaemonEventMsg } from "@cadre/protocol";
```

Replace the `onConnection` method with:

```ts
  private onConnection(socket: WebSocket): void {
    const connectionId = randomUUID();
    const sendToSocket = (event: DaemonEventMsg) => {
      try {
        socket.send(encodeFrame(event));
      } catch (err) {
        this.options.onError?.(err as Error);
      }
    };
    const unsubscribe = this.host.onEvent(sendToSocket);
    const ctx: ReplyContext = { connectionId, reply: sendToSocket };
    socket.on("message", (data: { toString(): string }) => {
      const command = decodeClientFrame(data.toString());
      if (!command) return;
      if (command.type === "client.hello") {
        // Transport owns socket→identity; the daemon reads it off ctx.
        ctx.identity = { userId: command.userId, name: command.name };
        return;
      }
      this.host.handle(command, ctx);
    });
    socket.on("close", () => {
      unsubscribe();
      this.host.onDisconnect?.(connectionId);
    });
    socket.on("error", (err) => this.options.onError?.(err));
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/transport exec vitest run src/e2e.test.ts`
Expected: PASS (existing transport e2e tests + the new identity/disconnect test).

- [ ] **Step 5: Typecheck**

Run: `pnpm --filter @cadre/transport typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add packages/transport/src/host.ts packages/transport/src/server.ts packages/transport/src/e2e.test.ts
git commit -m "feat(transport): add per-connection identity (client.hello) and disconnect notification"
```

---

## Task 3: Daemon Session — emit attributed user messages into the replay buffer

**Files:**
- Modify: `packages/daemon/src/session.ts`
- Test: `packages/daemon/src/session.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/daemon/src/session.test.ts` (inside the top-level, after the existing `describe("Session", …)` block — a new describe):

```ts
describe("Session.emitUserMessage", () => {
  it("emits an attributed user_message event with its own seq and buffers it", async () => {
    const { agent, queue } = (() => {
      const q = new AsyncEventQueue<NormalizedEvent>();
      const a: AgentSession = {
        events: q,
        async send() {},
        async respondPermission() {},
        async stop() { q.close(); },
      };
      return { agent: a, queue: q };
    })();
    const out: DaemonEventMsg[] = [];
    const session = new Session("s-1", agent, (e) => out.push(e), () => "T");
    session.begin(); // emits status seq 0
    session.emitUserMessage("u-1", "Alice", "hello");
    queue.close();

    const um = out.find((e) => e.type === "session.event" && e.event.kind === "user_message");
    expect(um).toEqual({
      type: "session.event",
      sessionId: "s-1",
      seq: 1,
      ts: "T",
      event: { kind: "user_message", data: { userId: "u-1", name: "Alice", text: "hello" } },
    });
    // It is in the replay buffer for late-joiners.
    expect(session.buffered(1).some((e) => e.event.kind === "user_message")).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred exec vitest run src/session.test.ts`
Expected: FAIL — `session.emitUserMessage` is not a function.

- [ ] **Step 3: Implement `emitUserMessage`**

In `packages/daemon/src/session.ts`, add this public method (place it right after the `send` method):

```ts
  /** Emit an attributed user message into the session's seq stream + replay buffer
   * so late-joiners replay who-said-what. Does NOT forward to the agent. */
  emitUserMessage(userId: string, name: string, text: string): void {
    this.emitEvent("user_message", { userId, name, text });
  }
```

(`emitEvent`'s `kind` parameter is typed `NormalizedEvent["kind"]`, which equals the protocol `EventKind` and now includes `"user_message"`, so this type-checks.)

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred exec vitest run src/session.test.ts`
Expected: PASS (existing Session tests + the new emitUserMessage test).

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/session.ts packages/daemon/src/session.test.ts
git commit -m "feat(cadred): add Session.emitUserMessage for attributed, replayable user messages"
```

---

## Task 4: Daemon SessionManager — presence, attribution, detach, disconnect

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.presence.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `packages/daemon/src/manager.presence.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg, PresenceMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((r) => setTimeout(r, 10));
function seqIds(ids: string[]) {
  let i = 0;
  return () => ids[i++] ?? `extra-${i}`;
}
function ctxFor(connectionId: string, identity?: { userId: string; name: string }): ReplyContext {
  return { connectionId, identity, reply: () => {} };
}
function presenceFor(out: DaemonEventMsg[]): PresenceMsg[] {
  return out.filter((e): e is PresenceMsg => e.type === "presence");
}

async function managerWithSession(): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const fake = new FakeAdapter({ scripted: [] });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
  await flush();
  return { mgr, out };
}

describe("SessionManager presence", () => {
  it("emits presence with both viewers when two connections attach", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    expect(presenceFor(out).at(-1)).toEqual({
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Alice" }, { userId: "u-2", name: "Bob" }],
    });
  });

  it("de-duplicates viewers by userId across connections", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-2", { userId: "u-1", name: "Alice" }));
    expect(presenceFor(out).at(-1)?.viewers).toEqual([{ userId: "u-1", name: "Alice" }]);
  });

  it("drops a viewer on session.detach", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    mgr.handle({ type: "session.detach", sessionId: "s-1" }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    expect(presenceFor(out).at(-1)?.viewers).toEqual([{ userId: "u-1", name: "Alice" }]);
  });

  it("drops all of a connection's viewers on disconnect", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    mgr.onDisconnect("c-1");
    expect(presenceFor(out).at(-1)?.viewers).toEqual([{ userId: "u-2", name: "Bob" }]);
  });
});

describe("SessionManager attribution", () => {
  it("emits a user_message event using ctx identity before forwarding to the agent", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "m-1" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    const um = out.find((e) => e.type === "session.event" && e.event.kind === "user_message");
    expect(um?.type === "session.event" && um.event.data).toEqual({ userId: "u-1", name: "Alice", text: "hi" });
  });

  it("falls back to the command userId as the name when no identity is present", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-9", text: "yo", clientMsgId: "m-2" },
      ctxFor("c-9"),
    );
    await flush();
    const um = out.find((e) => e.type === "session.event" && e.event.kind === "user_message");
    expect(um?.type === "session.event" && um.event.data).toEqual({ userId: "u-9", name: "u-9", text: "yo" });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred exec vitest run src/manager.presence.test.ts`
Expected: FAIL — no `presence` events emitted, `onDisconnect` not a method, no `user_message` emitted.

- [ ] **Step 3a: Add the connection registry and Viewer import**

In `packages/daemon/src/manager.ts`, update the protocol import to add `Viewer`:

```ts
import type { ClientCommandMsg, DaemonEventMsg, SessionClass, SessionSummary, Vendor, Viewer } from "@cadre/protocol";
```

Add a connection registry field alongside the other private fields (after `claimedNativeIds`):

```ts
  // connectionId → { identity, sessions it is attached to }. Drives presence; cleared on
  // detach/disconnect. Identity is client-asserted (client.hello), unauthenticated — see spec.
  private readonly connections = new Map<string, { identity: Viewer; sessions: Set<string> }>();
```

- [ ] **Step 3b: Update the default ctx and route the new commands**

Replace the `handle` method's signature default and switch with:

```ts
  handle(command: ClientCommandMsg, ctx: ReplyContext = { connectionId: "direct", reply: () => {} }): void {
    switch (command.type) {
      case "session.spawn":
        this.spawn(command);
        return;
      case "session.input":
        this.input(command, ctx);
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
      case "session.detach":
        this.detach(command, ctx);
        return;
      case "session.takeover":
        void this.takeover(command);
        return;
      case "client.hello":
        // Identity is captured by the transport onto ctx; no-op if it reaches here.
        return;
    }
  }
```

- [ ] **Step 3c: Add the presence helpers**

Add a module-level helper near the bottom of the file (next to `defaultIdHint`):

```ts
function identityOf(ctx: ReplyContext): Viewer {
  return ctx.identity ?? { userId: `anon-${ctx.connectionId.slice(0, 8)}`, name: "anonymous" };
}
```

Add these private methods to the `SessionManager` class (place them after `attach`):

```ts
  private detach(
    command: Extract<ClientCommandMsg, { type: "session.detach" }>,
    ctx: ReplyContext,
  ): void {
    const conn = this.connections.get(ctx.connectionId);
    if (!conn || !conn.sessions.delete(command.sessionId)) return;
    this.emitPresence(command.sessionId);
  }

  /** Called by the transport when a connection closes; drop its attachments. */
  onDisconnect(connectionId: string): void {
    const conn = this.connections.get(connectionId);
    if (!conn) return;
    this.connections.delete(connectionId);
    for (const sessionId of conn.sessions) this.emitPresence(sessionId);
  }

  private emitPresence(sessionId: string): void {
    const seen = new Set<string>();
    const viewers: Viewer[] = [];
    for (const conn of this.connections.values()) {
      if (!conn.sessions.has(sessionId)) continue;
      if (seen.has(conn.identity.userId)) continue;
      seen.add(conn.identity.userId);
      viewers.push(conn.identity);
    }
    this.emit({ type: "presence", sessionId, viewers });
  }
```

- [ ] **Step 3d: Record attachments in `attach` and emit presence**

Replace the `attach` method body's tail so it registers the connection and emits presence. The full method becomes:

```ts
  private attach(
    command: Extract<ClientCommandMsg, { type: "session.attach" }>,
    ctx: ReplyContext,
  ): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      // reply to the requester only (not this.emit broadcast) — emitError would broadcast
      ctx.reply({
        type: "session.event",
        sessionId: command.sessionId,
        seq: 0,
        ts: this.now(),
        event: { kind: "error", data: { message: `unknown session ${command.sessionId}` } },
      });
      return;
    }
    const conn = this.connections.get(ctx.connectionId) ?? { identity: identityOf(ctx), sessions: new Set<string>() };
    conn.identity = identityOf(ctx);
    conn.sessions.add(command.sessionId);
    this.connections.set(ctx.connectionId, conn);
    for (const event of session.buffered(command.fromSeq)) ctx.reply(event);
    this.emitPresence(command.sessionId);
  }
```

- [ ] **Step 3e: Attribute input via a user_message event**

Replace the `input` method with (note the new `ctx` parameter and the `emitUserMessage` call before `send`):

```ts
  private input(command: Extract<ClientCommandMsg, { type: "session.input" }>, ctx: ReplyContext): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (this.summaries.get(command.sessionId)?.class === "human-started") {
      this.emitError(command.sessionId, "session is read-only (human-started); use takeover");
      return;
    }
    const who = ctx.identity ?? { userId: command.userId, name: command.userId };
    session.emitUserMessage(who.userId, who.name, command.text);
    void session.send(command.text);
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred exec vitest run src/manager.presence.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Run the full daemon suite to catch regressions**

Run: `pnpm --filter cadred test`
Expected: PASS — existing manager/session/mirror/takeover tests still green. (The `input` signature changed internally only; `handle` callers are unaffected.)

- [ ] **Step 6: Typecheck**

Run: `pnpm --filter cadred typecheck`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.presence.test.ts
git commit -m "feat(cadred): track presence, attribute user input, handle detach/disconnect"
```

---

## Task 5: Client store — display name + presence state

**Files:**
- Modify: `packages/client/src/store/store.ts`
- Test: `packages/client/src/store/store.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/client/src/store/store.test.ts`:

```ts
describe("phase 3a store state", () => {
  it("defaults a display name and persists setName", () => {
    const store = createSessionStore();
    expect(store.getState().name).toBeTypeOf("string");
    expect(store.getState().name.length).toBeGreaterThan(0);
    store.getState().setName("Alice");
    expect(store.getState().name).toBe("Alice");
  });

  it("applies presence events into the presence map", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Alice" }, { userId: "u-2", name: "Bob" }],
    });
    expect(store.getState().presence.get("s-1")).toEqual([
      { userId: "u-1", name: "Alice" },
      { userId: "u-2", name: "Bob" },
    ]);
  });
});
```

(If `createSessionStore` is not already imported at the top of `store.test.ts`, add `import { createSessionStore } from "./store.js";` — check the existing imports first and reuse them.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client exec vitest run src/store/store.test.ts`
Expected: FAIL — `name`, `setName`, and `presence` do not exist on the store.

- [ ] **Step 3a: Add types and imports**

In `packages/client/src/store/store.ts`, update the protocol import to add `Viewer`:

```ts
import type { DaemonEventMsg, SessionEventMsg, SessionSummary, Viewer } from "@cadre/protocol";
```

In the `SessionState` interface, add the `name` and `presence` fields (after `userId` and `transcripts` respectively) and the `setName` action:

```ts
  userId: string;
  name: string;
```

```ts
  transcripts: Map<string, SessionEventMsg[]>;
  presence: Map<string, Viewer[]>;
```

```ts
  setUserId(userId: string): void;
  setName(name: string): void;
```

In `PersistedSettings`, add `name`:

```ts
interface PersistedSettings {
  daemonUrl: string;
  userId: string;
  name: string;
  themeId: string;
  themeMode: ThemeMode;
  fonts: FontSelection;
  dockLayout?: unknown;
  workspaces: Workspace[];
}
```

- [ ] **Step 3b: Default the name and persist it**

In `loadSettings`, extend the `fallback` object. The `userId` is generated first; default `name` to that same id so it is unique and obviously editable:

```ts
  const userId = `gui-${Math.random().toString(36).slice(2, 8)}`;
  const fallback: PersistedSettings = {
    daemonUrl: "ws://127.0.0.1:7878",
    userId,
    name: userId,
    themeId: "quiet-editorial",
    themeMode: "system",
    fonts: DEFAULT_FONTS,
    workspaces: [],
  };
```

In `currentSettings`, include `name`:

```ts
function currentSettings(get: () => SessionState): PersistedSettings {
  const s = get();
  return { daemonUrl: s.daemonUrl, userId: s.userId, name: s.name, themeId: s.themeId, themeMode: s.themeMode, fonts: s.fonts, dockLayout: s.dockLayout, workspaces: s.workspaces };
}
```

- [ ] **Step 3c: Wire initial state, the setter, and the presence applyEvent case**

In `createSessionStore`, add to the initial state object (after `userId: initial.userId,`):

```ts
    name: initial.name,
```

and (after `transcripts: new Map(),`):

```ts
    presence: new Map(),
```

Add the `setName` action (after `setUserId`):

```ts
    setName: (name) => { set({ name }); saveSettings(currentSettings(get)); },
```

Add a `presence` case to the `applyEvent` switch (before `default:`):

```ts
          case "presence": {
            const presence = new Map(prev.presence);
            presence.set(event.sessionId, event.viewers);
            return { presence };
          }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client exec vitest run src/store/store.test.ts`
Expected: PASS (existing store tests + the two new ones).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts
git commit -m "feat(desktop): add display name and presence state to the client store"
```

---

## Task 6: Client controller — hello on connect, attach/detach methods

**Files:**
- Modify: `packages/client/src/store/controller.ts`

(The behavior here is covered by the Task 9 e2e test; this task has no standalone unit test. The interface additions are exercised in Task 9.)

- [ ] **Step 1: Add `attach`/`detach` to the Controller interface**

In `packages/client/src/store/controller.ts`, extend the `Controller` interface:

```ts
export interface Controller {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  spawn(vendor: Vendor, cwd: string): void;
  openSession(sessionId: string): void;
  attach(sessionId: string): void;
  detach(sessionId: string): void;
  sendInput(sessionId: string, text: string): void;
  decide(sessionId: string, requestId: string, decision: "allow" | "deny"): void;
  takeover(sessionId: string): void;
}
```

- [ ] **Step 2: Send `client.hello` on connect**

Replace the `connect` method with (sends hello before listing):

```ts
    async connect() {
      const { daemonUrl, userId, name, setConnection } = store.getState();
      setConnection("connecting");
      try {
        await engine.connect(daemonUrl);
        setConnection("connected");
        engine.send({ type: "client.hello", userId, name });
        engine.send({ type: "session.list" });
      } catch (err) {
        setConnection("error", err instanceof Error ? err.message : String(err));
      }
    },
```

- [ ] **Step 3: Add the `attach`/`detach` methods**

In the returned controller object, add (after `openSession`):

```ts
    attach(sessionId) {
      engine.send({ type: "session.attach", sessionId, fromSeq: 0 });
    },
    detach(sessionId) {
      engine.send({ type: "session.detach", sessionId });
    },
```

- [ ] **Step 4: Typecheck**

Run: `pnpm --filter @cadre/client typecheck`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/controller.ts
git commit -m "feat(desktop): send client.hello on connect; add attach/detach controller methods"
```

---

## Task 7: Client UI — presence bar, attributed transcript, panel lifecycle

**Files:**
- Modify: `packages/client/src/components/TranscriptView.tsx`
- Modify: `packages/client/src/components/SessionPanel.tsx`

(UI rendering is verified manually per the project's UI-testing guidance; the data path is covered by Task 9.)

- [ ] **Step 1: Render `user_message` lines with the sender name**

In `packages/client/src/components/TranscriptView.tsx`, add a `user_message` case to `lineFor` (before `default:`):

```ts
    case "user_message":
      return `${String(d.name ?? d.userId ?? "?")}: ${String(d.text ?? "")}`;
```

And add a color class to the `KIND` map so attributed messages are visually distinct:

```ts
const KIND: Record<string, string> = {
  error: "text-destructive",
  status: "text-muted-foreground",
  tool_call: "text-muted-foreground",
  tool_result: "text-ok",
  user_message: "text-primary",
};
```

- [ ] **Step 2: Add the attach/detach lifecycle effect and a presence bar to SessionPanel**

In `packages/client/src/components/SessionPanel.tsx`, add the `useEffect` import at the top:

```ts
import { useEffect } from "react";
```

Add the presence selector alongside the existing selectors:

```ts
  const viewers = useSessionState((s) => s.presence.get(sessionId)) ?? [];
```

Add the lifecycle effect inside the component (before the `return`):

```ts
  useEffect(() => {
    controller.attach(sessionId);
    return () => controller.detach(sessionId);
  }, [controller, sessionId]);
```

Add a presence bar as the first child of the outer `div` (before `<TranscriptView … />`):

```tsx
      {viewers.length > 0 ? (
        <div className="flex items-center gap-1 border-b border-border px-3 py-1 text-xs text-muted-foreground">
          <span>Viewing:</span>
          {viewers.map((v) => (
            <span
              key={v.userId}
              title={v.name}
              className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium text-foreground"
            >
              {v.name.slice(0, 2).toUpperCase()}
            </span>
          ))}
        </div>
      ) : null}
```

- [ ] **Step 3: Typecheck + run the client test suite**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client test`
Expected: PASS — existing component/store/e2e tests still green.

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/components/TranscriptView.tsx packages/client/src/components/SessionPanel.tsx
git commit -m "feat(desktop): show presence avatars and attributed user messages; attach/detach on panel lifecycle"
```

---

## Task 8: CLI — `--name` flag and client.hello

**Files:**
- Modify: `packages/cli/src/cli.ts`
- Modify: `packages/cli/src/session-client.ts`
- Modify: `packages/cli/src/bin.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/cli/src/session-client.test.ts` (check the existing imports/helpers at the top of that file and reuse them — it already constructs a fake `TransportClient` and captures sent commands; mirror that setup). Add:

```ts
describe("runSession identity", () => {
  it("sends client.hello with the provided name before spawning", async () => {
    const sent: ClientCommandMsg[] = [];
    const client = {
      connect: async () => {},
      close: async () => {},
      onEvent: () => () => {},
      send: (c: ClientCommandMsg) => sent.push(c),
    } as unknown as TransportClient;

    async function* noInput(): AsyncIterable<string> {}

    await runSession({
      client,
      spawn: { vendor: "claude", cwd: "." },
      permissions: "deny",
      userId: "u-1",
      name: "Alice",
      stdout: () => {},
      stderr: () => {},
      input: noInput(),
    });

    expect(sent[0]).toEqual({ type: "client.hello", userId: "u-1", name: "Alice" });
    expect(sent[1]?.type).toBe("session.spawn");
  });
});
```

(Add `import type { ClientCommandMsg } from "@cadre/protocol";` and `import type { TransportClient } from "@cadre/transport";` at the top of the test file if not already present.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadre exec vitest run src/session-client.test.ts`
Expected: FAIL — `RunSessionOptions` has no `name`; no `client.hello` is sent.

- [ ] **Step 3a: Send client.hello in runSession**

In `packages/cli/src/session-client.ts`, add `name` to `RunSessionOptions`:

```ts
export interface RunSessionOptions {
  client: TransportClient;
  spawn: { vendor: Vendor; cwd: string; adapterId?: string };
  permissions: PermissionPolicy;
  userId: string;
  name: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  input: AsyncIterable<string>;
}
```

Destructure `name`:

```ts
  const { client, spawn, permissions, userId, name, stdout, stderr, input } = options;
```

In the `try` block, send `client.hello` immediately after `connect()` and before the spawn command:

```ts
  try {
    await client.connect();
    client.send({ type: "client.hello", userId, name });
    client.send(spawnCommand);
```

- [ ] **Step 3b: Parse `--name` and thread it through `cli.ts`**

In `packages/cli/src/cli.ts`, add `name` to the parsed spawn command type:

```ts
export type ParsedCommand =
  | { cmd: "up"; port: number }
  | { cmd: "spawn"; vendor: Vendor; cwd: string; adapterId?: string; url: string; permissions: PermissionPolicy; name?: string }
  | { cmd: "error"; message: string };
```

Add `name` to the `spawn` `parseArgs` options:

```ts
        options: {
          vendor: { type: "string" },
          cwd: { type: "string" },
          adapter: { type: "string" },
          url: { type: "string" },
          permissions: { type: "string" },
          name: { type: "string" },
        },
```

Include it in the returned spawn object:

```ts
      return {
        cmd: "spawn",
        vendor: values.vendor,
        cwd: values.cwd ?? process.cwd(),
        adapterId: values.adapter,
        url: values.url ?? "ws://127.0.0.1:7878",
        permissions,
        name: values.name,
      };
```

Add `name` to the `CliIo` interface:

```ts
export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
  input: AsyncIterable<string>;
  userId: string;
  name: string;
  waitForShutdown(): Promise<void>;
}
```

Pass `name` into `runSession` (prefer the `--name` flag, fall back to the IO default):

```ts
    await runSession({
      client,
      spawn: { vendor: parsed.vendor, cwd: parsed.cwd, adapterId: parsed.adapterId },
      permissions: parsed.permissions,
      userId: io.userId,
      name: parsed.name ?? io.name,
      stdout: io.stdout,
      stderr: io.stderr,
      input: io.input,
    });
```

Also update the `USAGE` spawn line to mention `--name`:

```ts
  "  cadre spawn --vendor claude|codex [--adapter <id>] [--cwd <path>] [--url <ws-url>] [--permissions allow|deny|prompt] [--name <display-name>]",
```

- [ ] **Step 3c: Default the IO name in bin.ts**

In `packages/cli/src/bin.ts`, add `name` to the `io` object:

```ts
const io: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  input: stdinLines(),
  userId: os.userInfo().username || "cli",
  name: os.userInfo().username || "cli",
  waitForShutdown,
};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadre exec vitest run src/session-client.test.ts`
Expected: PASS.

- [ ] **Step 5: Run the full CLI suite + typecheck**

Run: `pnpm --filter cadre test && pnpm --filter cadre typecheck`
Expected: PASS — existing CLI tests (which construct `CliIo`/`runSession`) may need the new `name` field; if any fail to compile, add `name: "cli"` to the test's `CliIo`/`runSession` options to match the new required field.

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/cli.ts packages/cli/src/session-client.ts packages/cli/src/bin.ts packages/cli/src/session-client.test.ts
git commit -m "feat(cli): add --name flag and send client.hello on spawn"
```

---

## Task 9: Multi-human end-to-end test (two clients, one daemon)

**Files:**
- Test: `packages/client/src/multihuman.e2e.test.ts` (create)

This is the spec's acceptance test: two real clients against one real in-process daemon, exercising identity → presence (de-duped) → attributed, replayable messages.

- [ ] **Step 1: Write the test**

Create `packages/client/src/multihuman.e2e.test.ts`:

```ts
import { describe, it, expect, afterEach } from "vitest";
import { AdapterRegistry, SessionManager } from "cadred";
import { FakeAdapter, type AgentAdapter } from "@cadre/adapter";
import { TransportServer } from "@cadre/transport";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController, type Controller } from "./store/controller.js";

async function waitFor(cond: () => boolean, ms = 1500): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

let server: TransportServer | undefined;
const engines: Engine[] = [];
afterEach(async () => {
  await Promise.all(engines.map((e) => e.disconnect()));
  engines.length = 0;
  await server?.stop();
  server = undefined;
});

function makeClient(url: string, userId: string, name: string): { store: ReturnType<typeof createSessionStore>; controller: Controller } {
  const store = createSessionStore();
  store.getState().setDaemonUrl(url);
  store.getState().setUserId(userId);
  store.getState().setName(name);
  const engine = createEngine();
  engines.push(engine);
  const controller = createController(store, engine);
  return { store, controller };
}

describe("multi-human end-to-end", () => {
  it("two clients see each other's presence (deduped) and attributed messages", async () => {
    const fake = new FakeAdapter({ scripted: [] });
    const asClaude: AgentAdapter = {
      id: "claude",
      vendor: fake.vendor,
      capabilities: fake.capabilities,
      start: (opts) => fake.start(opts),
    };
    const registry = new AdapterRegistry();
    registry.register(asClaude);
    const manager = new SessionManager({ registry });
    server = new TransportServer(manager);
    await server.start();
    const url = `ws://127.0.0.1:${server.port}`;

    const alice = makeClient(url, "u-a", "Alice");
    const bob = makeClient(url, "u-b", "Bob");
    await alice.controller.connect();
    await bob.controller.connect();

    alice.controller.spawn("claude", ".");
    await waitFor(() => alice.store.getState().sessions.size === 1);
    const sessionId = [...alice.store.getState().sessions.keys()][0];
    // Bob learns about the session via the lifecycle broadcast.
    await waitFor(() => bob.store.getState().sessions.has(sessionId));

    alice.controller.attach(sessionId);
    bob.controller.attach(sessionId);

    // Both clients converge on a 2-viewer presence snapshot.
    await waitFor(() => (alice.store.getState().presence.get(sessionId)?.length ?? 0) === 2);
    const names = (alice.store.getState().presence.get(sessionId) ?? []).map((v) => v.name).sort();
    expect(names).toEqual(["Alice", "Bob"]);

    // Alice sends; Bob sees an attributed user_message.
    alice.controller.sendInput(sessionId, "hello team");
    await waitFor(() =>
      (bob.store.getState().transcripts.get(sessionId) ?? []).some(
        (e) =>
          e.event.kind === "user_message" &&
          (e.event.data as { name?: string; text?: string }).text === "hello team",
      ),
    );
    const um = (bob.store.getState().transcripts.get(sessionId) ?? []).find(
      (e) => e.event.kind === "user_message",
    );
    expect(um?.event.data).toEqual({ userId: "u-a", name: "Alice", text: "hello team" });

    // Deduplication: Alice attaching a second connection keeps her as one viewer.
    const alice2 = makeClient(url, "u-a", "Alice");
    await alice2.controller.connect();
    alice2.controller.attach(sessionId);
    await waitFor(() => bob.store.getState().sessions.has(sessionId));
    // Presence still lists exactly 2 distinct users.
    await new Promise((r) => setTimeout(r, 50));
    expect(bob.store.getState().presence.get(sessionId)?.length).toBe(2);
  });
});
```

- [ ] **Step 2: Run the test**

Run: `pnpm --filter @cadre/client exec vitest run src/multihuman.e2e.test.ts`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/multihuman.e2e.test.ts
git commit -m "test(desktop): multi-human presence + attribution end-to-end"
```

---

## Task 10: Full verification sweep

**Files:** none (verification only)

- [ ] **Step 1: Run the entire test suite**

Run: `pnpm -r test`
Expected: PASS across all packages.

- [ ] **Step 2: Typecheck the workspace**

Run: `pnpm -r typecheck`
Expected: no errors.

- [ ] **Step 3: Lint**

Run: `pnpm -r lint`
Expected: no errors. Fix any lint issues introduced, then re-run.

- [ ] **Step 4: Manual GUI smoke (UI verification)**

The project requires exercising UI changes in a browser. Start the web GUI and a daemon, open the same session in two browser windows (or one window + the CLI), and confirm: each shows the other in the "Viewing:" bar; a message sent from one renders as an attributed line (`Name: text`) in both; closing a tab removes that viewer from the other's presence bar.

Run (two terminals):
`pnpm dev:daemon`
`pnpm dev:gui:web`

If you cannot run the GUI in this environment, state that explicitly rather than claiming the UI works.

---

## Self-Review Notes

- **Spec coverage:** identity/`client.hello` (Tasks 1, 2, 6, 8) · presence + de-dup + detach + disconnect (Tasks 1, 2, 4, 7, 9) · attribution `user_message` + replay (Tasks 1, 3, 4, 7, 9) · raw-text-to-agent (Task 4, `input` forwards `command.text` unchanged) · broadcast-to-all routing retained (no routing change made) · client name handling (Task 5, 7) · CLI name (Task 8). Interim-identity flag lives in the spec; no code enforces auth, as intended.
- **Out of scope (do not implement):** turn-lock (3b), approval routing/audit (3c), roles (3d), async fallback (3e), per-session event routing, server-side name validation/persistence, OS-username lookup in the webview (GUI default name = userId).
- **Type consistency:** `Viewer = { userId, name }` used identically in protocol, daemon presence, and store. `user_message` data shape `{ userId, name, text }` matches `UserMessageData` across `Session.emitUserMessage`, manager `input`, and the transcript renderer. `ReplyContext` now `{ connectionId, identity?, reply }` everywhere it is constructed (transport server, manager default, tests).
