# Phase 3b — Turn-lock (advisory concurrency) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an advisory per-session "turn token" (the keyboard) so collaborators can see who is currently driving a session, without ever gating input.

**Architecture:** Clients send `turn.acquire`/`turn.release`; the daemon (single authority) tracks one holder per session, derives identity from `ReplyContext.identity` (3a), broadcasts a `turn { sessionId, holder, expiresAt }` event on every change, auto-releases on a 60s idle lease (re-armed by the holder's input) and on holder disconnect, and never rejects `session.input`. The GUI shows an indicator (composer stays enabled); the CLI participates via a `--lock` flag.

**Tech Stack:** TypeScript, Zod (protocol schemas), `ws` (transport — unchanged), Zustand (client store), React (client UI), Vitest (tests), pnpm workspaces.

**Spec:** `docs/superpowers/specs/2026-06-09-phase3b-turn-lock-design.md`

---

## Preconditions (3a must be built)

This plan assumes **Phase 3a** (`docs/superpowers/plans/2026-06-09-phase3a-identity-presence-attribution.md`) is implemented. It relies on these 3a-provided symbols:

- `@cadre/protocol`: the `Viewer` type (`{ userId, name }`) exported from `events.ts`.
- `@cadre/transport`: `ReplyContext` carries `connectionId: string` and `identity?: { userId, name }`; `SessionHost.onDisconnect?(connectionId)` is wired.
- `cadred` `SessionManager`: imports `Viewer`; has the module-level `identityOf(ctx: ReplyContext): Viewer` helper; `handle(command, ctx)` switch dispatches with `ctx`; `private input(command, ctx)` emits a `user_message` and forwards raw text; `onDisconnect(connectionId)` exists and clears presence; the `connections` registry exists.
- `@cadre/client` store: has `applyEvent`; controller has `attach`/`detach`; `SessionPanel` has the presence bar + attach/detach `useEffect`.
- `@cadre/cli`: `RunSessionOptions` has `name`; `runSession` sends `client.hello` after `connect()`; `cli.ts` parses `--name`; `CliIo` has `name`.

If 3a is **not** built, stop and implement it first.

---

## File Structure

- `packages/protocol/src/commands.ts` — add `TurnAcquire`, `TurnRelease`; extend `ClientCommand`.
- `packages/protocol/src/events.ts` — add `Turn` event; extend `DaemonEvent`.
- `packages/protocol/src/turn.test.ts` — new; schema tests.
- `packages/daemon/src/manager.ts` — turn state map, `turnTimeoutMs`/`scheduleTimeout` deps, `acquireTurn`/`releaseTurn`/`armTurn`/`emitTurn`, lease refresh in `input`, turn release in `onDisconnect`, two new `handle` cases.
- `packages/daemon/src/manager.turn.test.ts` — new; daemon turn tests.
- `packages/client/src/store/store.ts` — add `turns` map + `turn` `applyEvent` case (ephemeral, not persisted).
- `packages/client/src/store/store.test.ts` — add a `turn` applyEvent test.
- `packages/client/src/store/controller.ts` — add `acquireTurn`/`releaseTurn`.
- `packages/client/src/components/SessionPanel.tsx` — turn indicator (composer stays enabled).
- `packages/client/src/turn.e2e.test.ts` — new; two-client advisory turn e2e.
- `packages/cli/src/session-client.ts` — `lock` option; `turn.acquire` on spawn, `turn.release` on exit; render `turn` holder.
- `packages/cli/src/cli.ts` — parse `--lock`; thread into `runSession`; usage line.

---

## Task 1: Protocol — turn commands + turn event schemas

**Files:**
- Modify: `packages/protocol/src/commands.ts`
- Modify: `packages/protocol/src/events.ts`
- Test: `packages/protocol/src/turn.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `packages/protocol/src/turn.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import {
  ClientCommand,
  DaemonEvent,
  TurnAcquire,
  TurnRelease,
  Turn,
} from "./index.js";

describe("phase 3b turn schemas", () => {
  it("parses turn.acquire and accepts it in the command union", () => {
    const cmd = { type: "turn.acquire", sessionId: "s-1" };
    expect(TurnAcquire.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd)).toEqual(cmd);
  });

  it("parses turn.release and accepts it in the command union", () => {
    const cmd = { type: "turn.release", sessionId: "s-1" };
    expect(TurnRelease.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd)).toEqual(cmd);
  });

  it("parses a held turn event and accepts it in the event union", () => {
    const ev = {
      type: "turn",
      sessionId: "s-1",
      holder: { userId: "u-1", name: "Alice" },
      expiresAt: "2026-06-09T00:01:00.000Z",
    };
    expect(Turn.parse(ev)).toEqual(ev);
    expect(DaemonEvent.parse(ev)).toEqual(ev);
  });

  it("parses a free turn event (holder + expiresAt null)", () => {
    const ev = { type: "turn", sessionId: "s-1", holder: null, expiresAt: null };
    expect(Turn.parse(ev)).toEqual(ev);
    expect(DaemonEvent.parse(ev)).toEqual(ev);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol exec vitest run src/turn.test.ts`
Expected: FAIL — `TurnAcquire`, `TurnRelease`, `Turn` are not exported.

- [ ] **Step 3a: Add the turn commands**

In `packages/protocol/src/commands.ts`, add these two schemas before the `ClientCommand` union (after `SessionTakeover`):

```ts
export const TurnAcquire = z.object({
  type: z.literal("turn.acquire"),
  sessionId: SessionId,
});
export type TurnAcquireMsg = z.infer<typeof TurnAcquire>;

export const TurnRelease = z.object({
  type: z.literal("turn.release"),
  sessionId: SessionId,
});
export type TurnReleaseMsg = z.infer<typeof TurnRelease>;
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
  TurnAcquire,
  TurnRelease,
]);
export type ClientCommandMsg = z.infer<typeof ClientCommand>;
```

(`ClientHello`/`SessionDetach` are 3a members; keep them. Identity for turn commands comes from `ReplyContext`, so no `userId` field — a deliberate divergence from DESIGN §8's illustrative schema, consistent with `session.attach`/`detach`.)

- [ ] **Step 3b: Add the turn event**

In `packages/protocol/src/events.ts`, add this schema after `SessionLifecycle` (note `Viewer` and `Timestamp` are already in scope — `Viewer` from 3a, `Timestamp` from the existing import):

```ts
export const Turn = z.object({
  type: z.literal("turn"),
  sessionId: SessionId,
  holder: Viewer.nullable(),
  expiresAt: Timestamp.nullable(),
});
export type TurnMsg = z.infer<typeof Turn>;
```

Extend the `DaemonEvent` union to include `Turn`:

```ts
export const DaemonEvent = z.discriminatedUnion("type", [
  SessionEvent,
  SessionListResult,
  SessionLifecycle,
  Presence,
  Turn,
]);
export type DaemonEventMsg = z.infer<typeof DaemonEvent>;
```

(`Presence` is the 3a member; keep it.)

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol exec vitest run src/turn.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Typecheck the package**

Run: `pnpm --filter @cadre/protocol typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/src/commands.ts packages/protocol/src/events.ts packages/protocol/src/turn.test.ts
git commit -m "feat(protocol): add turn.acquire, turn.release commands and turn event"
```

---

## Task 2: Daemon — turn state, acquire/release, idle lease, disconnect release

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.turn.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `packages/daemon/src/manager.turn.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg, TurnMsg } from "@cadre/protocol";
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
function turns(out: DaemonEventMsg[]): TurnMsg[] {
  return out.filter((e): e is TurnMsg => e.type === "turn");
}

async function managerWithSession(
  opts: { turnTimeoutMs?: number; scheduleTimeout?: (cb: () => void, ms: number) => () => void } = {},
): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const fake = new FakeAdapter({ scripted: [] });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T", ...opts });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
  await flush();
  return { mgr, out };
}

describe("SessionManager turn", () => {
  it("emits a holder on acquire of a free session", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(turns(out).at(-1)?.holder).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("does not steal: a different user's acquire re-emits the current holder", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    expect(turns(out).at(-1)?.holder).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("clears the holder on release by the holder", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.handle({ type: "turn.release", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(turns(out).at(-1)?.holder).toBeNull();
  });

  it("ignores release by a non-holder", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    const before = turns(out).length;
    mgr.handle({ type: "turn.release", sessionId: "s-1" }, ctxFor("c-2", { userId: "u-2", name: "Bob" }));
    expect(turns(out).length).toBe(before);
    expect(turns(out).at(-1)?.holder).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("auto-releases when the idle lease fires", async () => {
    let fire: (() => void) | undefined;
    const schedule = (cb: () => void) => {
      fire = cb;
      return () => {};
    };
    const { mgr, out } = await managerWithSession({ scheduleTimeout: schedule });
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(turns(out).at(-1)?.holder).not.toBeNull();
    fire?.();
    expect(turns(out).at(-1)?.holder).toBeNull();
  });

  it("the holder's input re-arms the lease", async () => {
    let arms = 0;
    const schedule = () => {
      arms++;
      return () => {};
    };
    const { mgr } = await managerWithSession({ scheduleTimeout: schedule });
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    expect(arms).toBe(1);
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "m-1" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    expect(arms).toBe(2);
  });

  it("releases the turn when the holding connection disconnects", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, ctxFor("c-1", { userId: "u-1", name: "Alice" }));
    mgr.onDisconnect("c-1");
    expect(turns(out).at(-1)?.holder).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred exec vitest run src/manager.turn.test.ts`
Expected: FAIL — no `turn` events emitted; `turn.acquire`/`turn.release` are unhandled.

- [ ] **Step 3a: Extend `TurnMsg` import and deps**

In `packages/daemon/src/manager.ts`, add `TurnMsg` to the protocol type import (the import already includes `Viewer` from 3a):

```ts
import type { ClientCommandMsg, DaemonEventMsg, SessionClass, SessionSummary, Vendor, Viewer } from "@cadre/protocol";
```

Add two optional deps to `SessionManagerDeps`:

```ts
export interface SessionManagerDeps {
  registry: AdapterRegistry;
  newId?: () => string;
  now?: () => string;
  turnTimeoutMs?: number;
  scheduleTimeout?: (cb: () => void, ms: number) => () => void;
}
```

Add the matching private fields (after the `now` field) and initialize them in the constructor:

```ts
  private readonly turnTimeoutMs: number;
  private readonly scheduleTimeout: (cb: () => void, ms: number) => () => void;
  // sessionId → current turn holder. Advisory: never gates input. cancel() stops the
  // idle lease; expiresAt is cosmetic (client countdown). See spec §4.
  private readonly turns = new Map<string, { holder: Viewer; connectionId: string; cancel: () => void; expiresAt: string }>();
```

```ts
  constructor(deps: SessionManagerDeps) {
    this.registry = deps.registry;
    this.newId = deps.newId ?? (() => randomUUID());
    this.now = deps.now ?? (() => new Date().toISOString());
    this.turnTimeoutMs = deps.turnTimeoutMs ?? 60_000;
    this.scheduleTimeout =
      deps.scheduleTimeout ??
      ((cb, ms) => {
        const t = setTimeout(cb, ms);
        return () => clearTimeout(t);
      });
  }
```

- [ ] **Step 3b: Route the new commands in `handle`**

In the `handle` switch, add two cases (after the `turn`-less 3a cases, before the closing brace):

```ts
      case "turn.acquire":
        this.acquireTurn(command, ctx);
        return;
      case "turn.release":
        this.releaseTurn(command, ctx);
        return;
```

- [ ] **Step 3c: Add the turn helpers**

Add these private methods to the `SessionManager` class (place them after `releaseTurn`'s neighbours — e.g. right after the `input` method):

```ts
  private emitTurn(sessionId: string): void {
    const t = this.turns.get(sessionId);
    this.emit({
      type: "turn",
      sessionId,
      holder: t ? t.holder : null,
      expiresAt: t ? t.expiresAt : null,
    });
  }

  private armTurn(sessionId: string, holder: Viewer, connectionId: string): void {
    this.turns.get(sessionId)?.cancel();
    const expiresAt = new Date(Date.now() + this.turnTimeoutMs).toISOString();
    const cancel = this.scheduleTimeout(() => {
      this.turns.delete(sessionId);
      this.emitTurn(sessionId);
    }, this.turnTimeoutMs);
    this.turns.set(sessionId, { holder, connectionId, cancel, expiresAt });
  }

  private acquireTurn(
    command: Extract<ClientCommandMsg, { type: "turn.acquire" }>,
    ctx: ReplyContext,
  ): void {
    if (!this.sessions.has(command.sessionId)) return;
    const who = identityOf(ctx);
    const existing = this.turns.get(command.sessionId);
    if (existing && existing.holder.userId !== who.userId) {
      // Contested: no stealing. Re-emit so the requester learns who holds it.
      this.emitTurn(command.sessionId);
      return;
    }
    this.armTurn(command.sessionId, who, ctx.connectionId);
    this.emitTurn(command.sessionId);
  }

  private releaseTurn(
    command: Extract<ClientCommandMsg, { type: "turn.release" }>,
    ctx: ReplyContext,
  ): void {
    const existing = this.turns.get(command.sessionId);
    if (!existing || existing.holder.userId !== identityOf(ctx).userId) return;
    existing.cancel();
    this.turns.delete(command.sessionId);
    this.emitTurn(command.sessionId);
  }
```

(`identityOf` is the 3a module-level helper; `TurnMsg` is imported for the test only and not referenced here.)

- [ ] **Step 3d: Re-arm the lease on the holder's input**

In the `input` method (3a signature `private input(command, ctx)`), after `void session.send(command.text);`, append:

```ts
    const turn = this.turns.get(command.sessionId);
    const who = ctx.identity ?? { userId: command.userId, name: command.userId };
    if (turn && turn.holder.userId === who.userId) {
      this.armTurn(command.sessionId, turn.holder, turn.connectionId);
      this.emitTurn(command.sessionId);
    }
```

(3a already computes a `who` at the top of `input`; if so, reuse it and omit the duplicate `const who` line here.)

- [ ] **Step 3e: Release held turns on disconnect**

In the existing `onDisconnect(connectionId)` method (added in 3a), add this block at the **top** of the method, before the `connections` lookup, so a turn held by a connection that never attached is still released:

```ts
    for (const [sessionId, turn] of this.turns) {
      if (turn.connectionId !== connectionId) continue;
      turn.cancel();
      this.turns.delete(sessionId);
      this.emitTurn(sessionId);
    }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred exec vitest run src/manager.turn.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 5: Run the full daemon suite + typecheck**

Run: `pnpm --filter cadred test && pnpm --filter cadred typecheck`
Expected: PASS — existing manager/session/mirror/presence tests still green; no type errors.

- [ ] **Step 6: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.turn.test.ts
git commit -m "feat(cadred): advisory per-session turn-lock (acquire/release, idle lease, disconnect release)"
```

---

## Task 3: Client store — turn state

**Files:**
- Modify: `packages/client/src/store/store.ts`
- Test: `packages/client/src/store/store.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/client/src/store/store.test.ts` (reuse the existing `createSessionStore` import at the top of the file):

```ts
describe("phase 3b turn state", () => {
  it("applies a held turn event into the turns map", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "turn",
      sessionId: "s-1",
      holder: { userId: "u-1", name: "Alice" },
      expiresAt: "2026-06-09T00:01:00.000Z",
    });
    expect(store.getState().turns.get("s-1")).toEqual({
      holder: { userId: "u-1", name: "Alice" },
      expiresAt: "2026-06-09T00:01:00.000Z",
    });
  });

  it("clears the holder on a free turn event", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "turn", sessionId: "s-1", holder: { userId: "u-1", name: "Alice" }, expiresAt: "x" });
    store.getState().applyEvent({ type: "turn", sessionId: "s-1", holder: null, expiresAt: null });
    expect(store.getState().turns.get("s-1")).toEqual({ holder: null, expiresAt: null });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client exec vitest run src/store/store.test.ts`
Expected: FAIL — `turns` does not exist on the store.

- [ ] **Step 3a: Add the type + import**

In `packages/client/src/store/store.ts`, update the protocol import to add `Viewer` (3a may already have added it — if so, leave it):

```ts
import type { DaemonEventMsg, SessionEventMsg, SessionSummary, Viewer } from "@cadre/protocol";
```

In the `SessionState` interface, add the `turns` field (after `transcripts`, or after 3a's `presence` if present):

```ts
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
```

(`turns` is ephemeral — do **not** add it to `PersistedSettings`/`currentSettings`.)

- [ ] **Step 3b: Initialize and apply**

In `createSessionStore`'s initial state object, after `transcripts: new Map(),` (or after 3a's `presence: new Map(),`):

```ts
    turns: new Map(),
```

Add a `turn` case to the `applyEvent` switch (before `default:`):

```ts
          case "turn": {
            const turns = new Map(prev.turns);
            turns.set(event.sessionId, { holder: event.holder, expiresAt: event.expiresAt });
            return { turns };
          }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client exec vitest run src/store/store.test.ts`
Expected: PASS (existing store tests + the two new ones).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts
git commit -m "feat(desktop): track per-session turn holder in the client store"
```

---

## Task 4: Client controller — acquire/release turn

**Files:**
- Modify: `packages/client/src/store/controller.ts`

(Behavior is exercised by the Task 7 e2e; no standalone unit test.)

- [ ] **Step 1: Add to the Controller interface**

In `packages/client/src/store/controller.ts`, extend the `Controller` interface (after `takeover`):

```ts
  acquireTurn(sessionId: string): void;
  releaseTurn(sessionId: string): void;
```

- [ ] **Step 2: Implement the methods**

In the returned controller object, add (after `takeover`):

```ts
    acquireTurn(sessionId) {
      engine.send({ type: "turn.acquire", sessionId });
    },
    releaseTurn(sessionId) {
      engine.send({ type: "turn.release", sessionId });
    },
```

- [ ] **Step 3: Typecheck**

Run: `pnpm --filter @cadre/client typecheck`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/store/controller.ts
git commit -m "feat(desktop): add acquireTurn/releaseTurn controller methods"
```

---

## Task 5: Client UI — turn indicator (composer stays enabled)

**Files:**
- Modify: `packages/client/src/components/SessionPanel.tsx`

(UI rendering is verified manually per the project's UI-testing guidance; the data path is covered by Task 7.)

- [ ] **Step 1: Add the turn selector**

In `packages/client/src/components/SessionPanel.tsx`, add alongside the existing selectors (after the `readOnly` selector):

```ts
  const userId = useSessionState((s) => s.userId);
  const turn = useSessionState((s) => s.turns.get(sessionId));
  const holder = turn?.holder ?? null;
  const iHoldIt = holder?.userId === userId;
```

- [ ] **Step 2: Render the indicator**

Add this block as the first child of the outer `div` (immediately before `<TranscriptView … />`), shown only for writable running sessions:

```tsx
      {!readOnly && status === "running" ? (
        <div className="flex items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground">
          {holder ? (
            <span>🔑 {iHoldIt ? "You hold the keyboard" : `${holder.name} holds the keyboard`}</span>
          ) : (
            <span>🔑 Keyboard free</span>
          )}
          {iHoldIt ? (
            <button
              type="button"
              className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => controller.releaseTurn(sessionId)}
            >
              Release
            </button>
          ) : (
            <button
              type="button"
              className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => controller.acquireTurn(sessionId)}
            >
              Take the keyboard
            </button>
          )}
        </div>
      ) : null}
```

The composer (`MessageInput`) is unchanged — it stays enabled regardless of who holds the turn (advisory).

- [ ] **Step 3: Typecheck + run the client suite**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client test`
Expected: PASS — existing component/store/e2e tests still green.

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/components/SessionPanel.tsx
git commit -m "feat(desktop): show advisory turn indicator with take/release (composer stays enabled)"
```

---

## Task 6: CLI — `--lock` flag (turn participant)

**Files:**
- Modify: `packages/cli/src/session-client.ts`
- Modify: `packages/cli/src/cli.ts`
- Test: `packages/cli/src/session-client.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/cli/src/session-client.test.ts` (reuse the file's existing fake `TransportClient` / sent-command capture pattern; mirror the 3a `runSession identity` test setup):

```ts
describe("runSession lock", () => {
  it("acquires the turn on spawn and releases on exit when lock is set", async () => {
    const sent: ClientCommandMsg[] = [];
    let emit: ((e: DaemonEventMsg) => void) | undefined;
    const client = {
      connect: async () => {},
      close: async () => {},
      onEvent: (h: (e: DaemonEventMsg) => void) => {
        emit = h;
        return () => {};
      },
      send: (c: ClientCommandMsg) => sent.push(c),
    } as unknown as TransportClient;

    // Gate input so it only ends AFTER we've emitted the spawned event — this makes
    // "acquire happens before release" deterministic rather than timing-dependent.
    let endInput!: () => void;
    const inputDone = new Promise<void>((r) => {
      endInput = r;
    });
    async function* gatedInput(): AsyncIterable<string> {
      await inputDone;
    }

    const run = runSession({
      client,
      spawn: { vendor: "claude", cwd: "." },
      permissions: "deny",
      userId: "u-1",
      name: "Alice",
      lock: true,
      stdout: () => {},
      stderr: () => {},
      input: gatedInput(),
    });

    // Let connect + client.hello + spawn run, then report the session spawned.
    await new Promise((r) => setTimeout(r, 0));
    emit?.({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "T",
      event: { kind: "status", data: { phase: "spawned" } },
    });
    await new Promise((r) => setTimeout(r, 0)); // let the spawned handler send turn.acquire
    endInput(); // now input ends → finally → turn.release
    await run;

    expect(sent.some((c) => c.type === "turn.acquire" && c.sessionId === "s-1")).toBe(true);
    expect(sent.some((c) => c.type === "turn.release" && c.sessionId === "s-1")).toBe(true);
  });

  it("sends no turn commands without lock", async () => {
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
      lock: false,
      stdout: () => {},
      stderr: () => {},
      input: noInput(),
    });
    expect(sent.some((c) => c.type === "turn.acquire" || c.type === "turn.release")).toBe(false);
  });
});
```

(Ensure `import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";` and `import type { TransportClient } from "@cadre/transport";` are present at the top of the test file.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadre exec vitest run src/session-client.test.ts`
Expected: FAIL — `RunSessionOptions` has no `lock`; no `turn.acquire`/`turn.release` is sent.

- [ ] **Step 3a: Add `lock` and the turn sends in `session-client.ts`**

In `packages/cli/src/session-client.ts`, add `lock` to `RunSessionOptions` (after `name`, which 3a added):

```ts
export interface RunSessionOptions {
  client: TransportClient;
  spawn: { vendor: Vendor; cwd: string; adapterId?: string };
  permissions: PermissionPolicy;
  userId: string;
  name: string;
  lock: boolean;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  input: AsyncIterable<string>;
}
```

Destructure `lock` (extend the existing destructure that 3a updated to include `name`):

```ts
  const { client, spawn, permissions, userId, name, lock, stdout, stderr, input } = options;
```

In the `onEvent` handler, render the turn holder and acquire on spawn. Replace the early guard so `turn` events are handled before the `session.event` filter — change the top of the handler from:

```ts
  const unsubscribe = client.onEvent((event: DaemonEventMsg) => {
    if (event.type !== "session.event") return;
```

to:

```ts
  const unsubscribe = client.onEvent((event: DaemonEventMsg) => {
    if (event.type === "turn") {
      stderr(event.holder ? `🔑 held by ${event.holder.name}` : "🔑 keyboard free");
      return;
    }
    if (event.type !== "session.event") return;
```

In the `status`/`spawned` branch, after `sessionId = event.sessionId;`, acquire the turn when locked:

```ts
    if (kind === "status" && d.phase === "spawned") {
      sessionId = event.sessionId;
      if (lock) client.send({ type: "turn.acquire", sessionId });
      for (const line of buffered) sendInput(line);
      buffered.length = 0;
      return;
    }
```

In the `finally` block, release before closing:

```ts
  } finally {
    if (lock && sessionId) client.send({ type: "turn.release", sessionId });
    unsubscribe();
    await client.close();
  }
```

- [ ] **Step 3b: Parse `--lock` and thread it through `cli.ts`**

In `packages/cli/src/cli.ts`, add `lock` to the `spawn` `ParsedCommand` variant (alongside the 3a `name?`):

```ts
  | { cmd: "spawn"; vendor: Vendor; cwd: string; adapterId?: string; url: string; permissions: PermissionPolicy; name?: string; lock: boolean }
```

Add `lock` to the spawn `parseArgs` options (boolean flag):

```ts
        options: {
          vendor: { type: "string" },
          cwd: { type: "string" },
          adapter: { type: "string" },
          url: { type: "string" },
          permissions: { type: "string" },
          name: { type: "string" },
          lock: { type: "boolean" },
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
        lock: values.lock ?? false,
      };
```

Pass `lock` into `runSession` (alongside the 3a `name`):

```ts
    await runSession({
      client,
      spawn: { vendor: parsed.vendor, cwd: parsed.cwd, adapterId: parsed.adapterId },
      permissions: parsed.permissions,
      userId: io.userId,
      name: parsed.name ?? io.name,
      lock: parsed.lock,
      stdout: io.stdout,
      stderr: io.stderr,
      input: io.input,
    });
```

Update the `USAGE` spawn line to mention `--lock` (extend the 3a line):

```ts
  "  cadre spawn --vendor claude|codex [--adapter <id>] [--cwd <path>] [--url <ws-url>] [--permissions allow|deny|prompt] [--name <display-name>] [--lock]",
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadre exec vitest run src/session-client.test.ts`
Expected: PASS.

- [ ] **Step 5: Run the full CLI suite + typecheck**

Run: `pnpm --filter cadre test && pnpm --filter cadre typecheck`
Expected: PASS — existing CLI tests that construct `runSession` options now require `lock`; if any fail to compile, add `lock: false` to those tests' options.

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/session-client.ts packages/cli/src/cli.ts packages/cli/src/session-client.test.ts
git commit -m "feat(cli): add --lock flag to participate in the advisory turn-lock"
```

---

## Task 7: Multi-human turn end-to-end (two clients, one daemon)

**Files:**
- Test: `packages/client/src/turn.e2e.test.ts` (create)

The spec's acceptance test: two real clients against one in-process daemon, proving the holder is broadcast, a non-holder can **still send** (advisory), and the idle lease auto-releases.

- [ ] **Step 1: Write the test**

Create `packages/client/src/turn.e2e.test.ts`:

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

describe("turn-lock end-to-end", () => {
  it("broadcasts the holder, lets a non-holder still send, and auto-releases on idle", async () => {
    const fake = new FakeAdapter({ scripted: [] });
    const asClaude: AgentAdapter = {
      id: "claude",
      vendor: fake.vendor,
      capabilities: fake.capabilities,
      start: (opts) => fake.start(opts),
    };
    const registry = new AdapterRegistry();
    registry.register(asClaude);
    // Short lease so the idle auto-release is observable.
    const manager = new SessionManager({ registry, turnTimeoutMs: 80 });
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
    await waitFor(() => bob.store.getState().sessions.has(sessionId));

    alice.controller.attach(sessionId);
    bob.controller.attach(sessionId);

    // Alice takes the keyboard; both clients see her as holder.
    alice.controller.acquireTurn(sessionId);
    await waitFor(() => bob.store.getState().turns.get(sessionId)?.holder?.userId === "u-a");
    expect(alice.store.getState().turns.get(sessionId)?.holder?.name).toBe("Alice");

    // Advisory: Bob can STILL send while Alice holds the turn.
    bob.controller.sendInput(sessionId, "bob speaks");
    await waitFor(() =>
      (bob.store.getState().transcripts.get(sessionId) ?? []).some(
        (e) =>
          e.event.kind === "user_message" &&
          (e.event.data as { text?: string }).text === "bob speaks",
      ),
    );

    // Idle lease (80ms) auto-releases; both clients converge on a free turn.
    await waitFor(() => bob.store.getState().turns.get(sessionId)?.holder === null);
    expect(alice.store.getState().turns.get(sessionId)?.holder).toBeNull();
  });
});
```

- [ ] **Step 2: Run the test**

Run: `pnpm --filter @cadre/client exec vitest run src/turn.e2e.test.ts`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/turn.e2e.test.ts
git commit -m "test(desktop): advisory turn-lock end-to-end (holder broadcast, non-holder send, idle release)"
```

---

## Task 8: Full verification sweep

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

Open the same session in two browser windows (or one window + a `cadre spawn --lock` CLI), and confirm: clicking **Take the keyboard** in one shows "🔑 Alice holds the keyboard" in the other; the other window's composer is **still enabled** and a message it sends is delivered (advisory); clicking **Release** (or waiting out the 60s lease, or closing the holder's tab) flips both back to "Keyboard free".

Run (two terminals):
`pnpm dev:daemon`
`pnpm dev:gui:web`

If you cannot run the GUI in this environment, state that explicitly rather than claiming the UI works.

---

## Self-Review Notes

- **Spec coverage:** advisory model / no input gating (Task 2 `input` unchanged on the send path; only re-arms the lease) · Approach A dedicated `turn` event + `turn.acquire`/`turn.release` (Tasks 1, 2) · identity from `ReplyContext` not command (Tasks 1, 2 via `identityOf`) · contested acquire = no-op re-emit (Task 2) · idle 60s lease, injectable, re-armed by holder input (Task 2) · disconnect release (Task 2) · client store + indicator, composer enabled (Tasks 3, 5) · CLI `--lock` participant + holder render (Task 6) · tests at every layer + advisory e2e (Tasks 1–3, 6, 7).
- **Out of scope (do not implement):** strict/mutex enforcement, per-session policy toggle, turn-gated approvals (3c), cross-machine turn state, CLI lease-render beyond a one-line status.
- **Type consistency:** `Turn` event `{ type, sessionId, holder: Viewer | null, expiresAt: Timestamp | null }` used identically in protocol, daemon `emitTurn`, store `applyEvent`, and e2e assertions. Turn-state map value `{ holder: Viewer; connectionId; cancel; expiresAt }` in the daemon vs the store's `{ holder: Viewer | null; expiresAt: string | null }` (store deliberately drops `connectionId`/`cancel` — those are daemon-internal). `acquireTurn`/`releaseTurn` named identically in the controller and used in `SessionPanel`/e2e. `scheduleTimeout(cb, ms) => cancel` signature matches between the dep default and the test fake.
```
