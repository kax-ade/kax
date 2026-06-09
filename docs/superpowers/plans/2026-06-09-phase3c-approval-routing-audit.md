# Phase 3c — Multi-viewer approval routing + audit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make permission approval a first-class multi-human surface — attribute each decision to the deciding human, resolve the first-response-wins race idempotently, and emit a replayable `approval_resolved` audit event.

**Architecture:** Routing is unchanged (prompts broadcast to all viewers; clients filter by `sessionId`). The daemon's `decision` path gains: identity attribution (from `ReplyContext`), a per-session resolved-request set so a duplicate decision for the same `requestId` is dropped, and an `approval_resolved` `session.event` (riding the existing replay buffer) recording who decided. Clients render the resolution and collapse the prompt to a decided badge.

**Tech Stack:** TypeScript, Zod (protocol schemas), `ws` (transport — unchanged), Zustand (client store), React (client UI), Vitest (tests), pnpm workspaces.

**Spec:** `docs/superpowers/specs/2026-06-09-phase3c-approval-routing-audit-design.md`

---

## Preconditions (3a must be built)

This plan assumes **Phase 3a** (`docs/superpowers/plans/2026-06-09-phase3a-identity-presence-attribution.md`) is implemented. It relies on:

- `@cadre/protocol`: the `Viewer` type (`{ userId, name }`) and `DisplayName` primitive; `EventKind` already contains `user_message` (3a).
- `@cadre/transport`: `ReplyContext` carries `identity?: { userId, name }`.
- `cadred` `SessionManager`: the module-level `identityOf(ctx): Viewer` helper; `handle(command, ctx)` dispatches with `ctx`; `Session.emitUserMessage` exists (the pattern `emitApprovalResolved` mirrors).
- `@cadre/client`: `TranscriptView` already has a `user_message` case + `KIND` map (3a); `SessionPanel` finds the pending `permission_request` and renders `PermissionPrompt`.

It is independent of 3b. If 3a is **not** built, stop and implement it first.

(Note: `DisplayName` already exists in `primitives.ts`, and `TranscriptView`'s `user_message` case may already be present — treat any "add" of those as a no-op if already there.)

---

## File Structure

- `packages/protocol/src/events.ts` — add `approval_resolved` to `EventKind`; add `ApprovalResolvedData`.
- `packages/protocol/src/approval.test.ts` — new; schema tests.
- `packages/daemon/src/session.ts` — add `emitApprovalResolved`.
- `packages/daemon/src/session.test.ts` — add `emitApprovalResolved` test.
- `packages/daemon/src/manager.ts` — resolved-request map; attributed, idempotent `decision(command, ctx)`; cleanup in `stop`.
- `packages/daemon/src/manager.approval.test.ts` — new; attribution + idempotency tests.
- `packages/client/src/components/TranscriptView.tsx` — render `approval_resolved`.
- `packages/client/src/components/PermissionPrompt.tsx` — optional decided-badge state.
- `packages/client/src/components/SessionPanel.tsx` — pass the matching resolution to `PermissionPrompt`.
- `packages/client/src/approval.e2e.test.ts` — new; two-client approval + audit e2e.
- `packages/cli/src/session-client.ts` — render `approval_resolved` status line.

---

## Task 1: Protocol — approval_resolved event kind + data schema

**Files:**
- Modify: `packages/protocol/src/events.ts`
- Test: `packages/protocol/src/approval.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `packages/protocol/src/approval.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { EventKind, ApprovalResolvedData } from "./index.js";

describe("phase 3c approval schemas", () => {
  it("EventKind includes approval_resolved", () => {
    expect(EventKind.options).toContain("approval_resolved");
  });

  it("parses a valid ApprovalResolvedData payload", () => {
    const data = { requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once" };
    expect(ApprovalResolvedData.parse(data)).toEqual(data);
  });

  it("rejects an ApprovalResolvedData missing the decider name", () => {
    const bad = { requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" };
    expect(() => ApprovalResolvedData.parse(bad)).toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol exec vitest run src/approval.test.ts`
Expected: FAIL — `approval_resolved` not in `EventKind`; `ApprovalResolvedData` not exported.

- [ ] **Step 3a: Add the event kind**

In `packages/protocol/src/events.ts`, add `"approval_resolved"` to the `EventKind` enum (the enum already contains `"user_message"` from 3a):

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
  "approval_resolved",
]);
export type EventKind = z.infer<typeof EventKind>;
```

- [ ] **Step 3b: Add `ApprovalResolvedData`**

Ensure the primitives import in `events.ts` includes `RequestId`, `UserId`, and `DisplayName` (add any that are missing):

```ts
import { SessionId, MachineId, Timestamp, Vendor, UserId, DisplayName, RequestId } from "./primitives.js";
```

Add this schema (place it near `UserMessageData`, after `SessionEvent`):

```ts
export const ApprovalResolvedData = z.object({
  requestId: RequestId,
  userId: UserId,
  name: DisplayName,
  decision: z.enum(["allow", "deny"]),
  scope: z.enum(["once", "session"]),
});
export type ApprovalResolvedData = z.infer<typeof ApprovalResolvedData>;
```

(No change to the `DaemonEvent` union — `approval_resolved` is carried inside the existing `SessionEvent.event.data`, which is `z.unknown()`.)

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol exec vitest run src/approval.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Typecheck the package**

Run: `pnpm --filter @cadre/protocol typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/src/events.ts packages/protocol/src/approval.test.ts
git commit -m "feat(protocol): add approval_resolved event kind and ApprovalResolvedData"
```

---

## Task 2: Daemon Session — emit attributed approval_resolved into the replay buffer

**Files:**
- Modify: `packages/daemon/src/session.ts`
- Test: `packages/daemon/src/session.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/daemon/src/session.test.ts` (mirror the existing `Session` test setup at the top of the file for constructing an `AgentSession` + queue):

```ts
describe("Session.emitApprovalResolved", () => {
  it("emits an attributed approval_resolved event with its own seq and buffers it", async () => {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    const agent: AgentSession = {
      events: queue,
      async send() {},
      async respondPermission() {},
      async stop() { queue.close(); },
    };
    const out: DaemonEventMsg[] = [];
    const session = new Session("s-1", agent, (e) => out.push(e), () => "T");
    session.begin(); // status seq 0
    session.emitApprovalResolved({ requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once" });
    queue.close();

    const ev = out.find((e) => e.type === "session.event" && e.event.kind === "approval_resolved");
    expect(ev).toEqual({
      type: "session.event",
      sessionId: "s-1",
      seq: 1,
      ts: "T",
      event: { kind: "approval_resolved", data: { requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once" } },
    });
    expect(session.buffered(1).some((e) => e.event.kind === "approval_resolved")).toBe(true);
  });
});
```

(If `AsyncEventQueue`, `NormalizedEvent`, `AgentSession`, or `DaemonEventMsg` are not already imported at the top of `session.test.ts`, add them — reuse the existing imports/pattern in that file.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred exec vitest run src/session.test.ts`
Expected: FAIL — `session.emitApprovalResolved` is not a function.

- [ ] **Step 3: Implement `emitApprovalResolved`**

In `packages/daemon/src/session.ts`, add the import for the data type:

```ts
import type { ApprovalResolvedData, DaemonEventMsg, SessionEventMsg } from "@cadre/protocol";
```

Add this public method (place it right after `respondPermission`):

```ts
  /** Emit an attributed approval_resolved event into the session's seq stream + replay
   * buffer so the transcript and late-joiners record who decided. Does NOT call the agent. */
  emitApprovalResolved(data: ApprovalResolvedData): void {
    this.emitEvent("approval_resolved", data);
  }
```

(`emitEvent`'s `kind` parameter is `NormalizedEvent["kind"]`, which equals the protocol `EventKind` and now includes `"approval_resolved"`, so this type-checks.)

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred exec vitest run src/session.test.ts`
Expected: PASS (existing Session tests + the new one).

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/session.ts packages/daemon/src/session.test.ts
git commit -m "feat(cadred): add Session.emitApprovalResolved for attributed, replayable audit events"
```

---

## Task 3: Daemon SessionManager — attributed, idempotent decision + audit

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.approval.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `packages/daemon/src/manager.approval.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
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
function resolvedEvents(out: DaemonEventMsg[]) {
  return out.filter((e) => e.type === "session.event" && e.event.kind === "approval_resolved");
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

describe("SessionManager approval attribution", () => {
  it("emits an attributed approval_resolved using ctx identity", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    const ev = resolvedEvents(out).at(-1);
    expect(ev?.type === "session.event" && ev.event.data).toEqual({
      requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once",
    });
  });

  it("falls back to the command userId as the name when no identity is present", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-2", userId: "u-9", decision: "deny", scope: "once" },
      ctxFor("c-9"),
    );
    await flush();
    const ev = resolvedEvents(out).at(-1);
    expect(ev?.type === "session.event" && ev.event.data).toEqual({
      requestId: "r-2", userId: "u-9", name: "u-9", decision: "deny", scope: "once",
    });
  });
});

describe("SessionManager approval idempotency", () => {
  it("ignores a second decision for the same requestId (no duplicate approval_resolved)", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-2", decision: "deny", scope: "once" },
      ctxFor("c-2", { userId: "u-2", name: "Bob" }),
    );
    await flush();
    const resolved = resolvedEvents(out);
    expect(resolved.length).toBe(1);
    expect(resolved[0]?.type === "session.event" && (resolved[0].event.data as { name: string }).name).toBe("Alice");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred exec vitest run src/manager.approval.test.ts`
Expected: FAIL — no `approval_resolved` emitted; `decision` takes no `ctx` and is not idempotent.

- [ ] **Step 3a: Add the resolved-request map**

In `packages/daemon/src/manager.ts`, ensure `Viewer` is in the protocol type import (3a adds it):

```ts
import type { ClientCommandMsg, DaemonEventMsg, SessionClass, SessionSummary, Vendor, Viewer } from "@cadre/protocol";
```

Add a per-session resolved-request map alongside the other private fields (after `claimedNativeIds`):

```ts
  // sessionId → requestId → who decided + outcome. First decision wins; later decisions for
  // the same requestId are dropped. This map IS the in-memory audit. Cleared in stop(). See spec §3.
  private readonly resolved = new Map<string, Map<string, { by: Viewer; decision: "allow" | "deny"; ts: string }>>();
```

- [ ] **Step 3b: Pass `ctx` to `decision` in `handle`**

In the `handle` switch, change the `permission.decision` case to forward `ctx`:

```ts
      case "permission.decision":
        this.decision(command, ctx);
        return;
```

- [ ] **Step 3c: Rewrite `decision` to attribute + de-duplicate + emit audit**

Replace the existing `decision` method with:

```ts
  private decision(command: Extract<ClientCommandMsg, { type: "permission.decision" }>, ctx: ReplyContext): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (this.summaries.get(command.sessionId)?.class === "human-started") {
      this.emitError(command.sessionId, "session is read-only (human-started); use takeover");
      return;
    }
    const perSession = this.resolved.get(command.sessionId) ?? new Map();
    if (perSession.has(command.requestId)) return; // idempotent: first decision wins, drop the rest
    const by = ctx.identity ?? { userId: command.userId, name: command.userId };
    perSession.set(command.requestId, { by, decision: command.decision, ts: this.now() });
    this.resolved.set(command.sessionId, perSession);
    void session.respondPermission(command.requestId, command.decision, command.scope);
    session.emitApprovalResolved({
      requestId: command.requestId,
      userId: by.userId,
      name: by.name,
      decision: command.decision,
      scope: command.scope,
    });
  }
```

- [ ] **Step 3d: Clean up resolved state on stop**

In the `stop` method, after `this.mirrorResumeIds.delete(sessionId);`, add:

```ts
    this.resolved.delete(sessionId);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred exec vitest run src/manager.approval.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Run the full daemon suite + typecheck**

Run: `pnpm --filter cadred test && pnpm --filter cadred typecheck`
Expected: PASS — existing manager/session/mirror/takeover tests still green. (The `decision` signature changed internally; `handle` is the only caller.) No type errors.

- [ ] **Step 6: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.approval.test.ts
git commit -m "feat(cadred): attribute permission decisions, resolve race idempotently, emit audit event"
```

---

## Task 4: Client TranscriptView — render approval_resolved

**Files:**
- Modify: `packages/client/src/components/TranscriptView.tsx`

(UI rendering is verified manually + via the Task 7 e2e data path.)

- [ ] **Step 1: Render `approval_resolved` lines**

In `packages/client/src/components/TranscriptView.tsx`, add an `approval_resolved` case to `lineFor` (before `default:`):

```ts
    case "approval_resolved":
      return `${String(d.name ?? d.userId ?? "?")} ${d.decision === "allow" ? "approved" : "denied"}: ${String(d.requestId ?? "")}`;
```

Add a color class to the `KIND` map so resolutions are visually distinct (the map already has `user_message` from 3a):

```ts
const KIND: Record<string, string> = {
  error: "text-destructive",
  status: "text-muted-foreground",
  tool_call: "text-muted-foreground",
  tool_result: "text-ok",
  user_message: "text-primary",
  approval_resolved: "text-ok",
};
```

- [ ] **Step 2: Typecheck + run the client suite**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client test`
Expected: PASS — existing tests still green.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/components/TranscriptView.tsx
git commit -m "feat(desktop): render approval_resolved lines in the transcript"
```

---

## Task 5: Client PermissionPrompt + SessionPanel — collapse to a decided badge

**Files:**
- Modify: `packages/client/src/components/PermissionPrompt.tsx`
- Modify: `packages/client/src/components/SessionPanel.tsx`

(UI verified manually; the data path is covered by Task 7.)

- [ ] **Step 1: Add an optional decided state to PermissionPrompt**

Replace the contents of `packages/client/src/components/PermissionPrompt.tsx` with:

```tsx
export function PermissionPrompt({
  requestId,
  tool,
  onDecide,
  resolution,
}: {
  requestId: string;
  tool: string;
  onDecide: (requestId: string, decision: "allow" | "deny") => void;
  resolution?: { name: string; decision: "allow" | "deny" };
}) {
  return (
    <div
      className="m-2 flex items-center gap-2 rounded-md px-3 py-2 text-sm"
      style={{
        backgroundColor: "color-mix(in srgb, var(--color-warn) 12%, transparent)",
        border: "1px solid color-mix(in srgb, var(--color-warn) 35%, var(--border))",
      }}
    >
      <span>Permission requested: {tool}</span>
      <span className="ml-auto flex gap-2">
        {resolution ? (
          <span className="text-muted-foreground">
            {resolution.decision === "allow" ? "✓ Approved" : "✗ Denied"} by {resolution.name}
          </span>
        ) : (
          <>
            <button className="rounded-md bg-primary px-3 py-1 text-primary-foreground hover:opacity-90" onClick={() => onDecide(requestId, "allow")}>Allow</button>
            <button className="rounded-md border border-border px-3 py-1 hover:bg-accent" onClick={() => onDecide(requestId, "deny")}>Deny</button>
          </>
        )}
      </span>
    </div>
  );
}
```

- [ ] **Step 2: Compute the matching resolution in SessionPanel**

In `packages/client/src/components/SessionPanel.tsx`, after the existing `pending` / `pendingData` lines, add a lookup for a matching `approval_resolved` event:

```ts
  const requestId = String(pendingData.requestId ?? "");
  const resolvedEvent = events.find(
    (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === requestId,
  );
  const resolution = resolvedEvent
    ? (() => {
        const d = resolvedEvent.event.data as { name?: string; userId?: string; decision: "allow" | "deny" };
        return { name: String(d.name ?? d.userId ?? "?"), decision: d.decision };
      })()
    : undefined;
```

- [ ] **Step 3: Render the decided badge when resolved (even if the session ended)**

Replace the permission block (the `{pending?.event.kind === "permission_request" ? ( … ) : null}` expression) with one that shows the decided badge as soon as a resolution exists:

```tsx
      {pending?.event.kind === "permission_request" ? (
        resolution ? (
          <PermissionPrompt
            requestId={requestId}
            tool={String(pendingData.tool ?? "tool")}
            onDecide={() => {}}
            resolution={resolution}
          />
        ) : status !== "running" ? (
          <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
            Session ended — decision no longer applicable.
          </div>
        ) : readOnly ? (
          <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
            Read-only mirror — permission decisions are made where this session was started.
          </div>
        ) : (
          <PermissionPrompt
            requestId={requestId}
            tool={String(pendingData.tool ?? "tool")}
            onDecide={(rid, decision) => controller.decide(sessionId, rid, decision)}
          />
        )
      ) : null}
```

- [ ] **Step 4: Typecheck + run the client suite**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client test`
Expected: PASS — existing component/store/e2e tests still green.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/PermissionPrompt.tsx packages/client/src/components/SessionPanel.tsx
git commit -m "feat(desktop): collapse permission prompt to a decided badge with approver identity"
```

---

## Task 6: CLI — render approval_resolved status line

**Files:**
- Modify: `packages/cli/src/session-client.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/cli/src/session-client.test.ts` (reuse the file's existing fake `TransportClient` + captured-output pattern):

```ts
describe("runSession approval audit", () => {
  it("prints who decided on an approval_resolved event", async () => {
    const out: string[] = [];
    let emit: ((e: DaemonEventMsg) => void) | undefined;
    const client = {
      connect: async () => {},
      close: async () => {},
      onEvent: (h: (e: DaemonEventMsg) => void) => {
        emit = h;
        return () => {};
      },
      send: () => {},
    } as unknown as TransportClient;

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
      lock: false,
      stdout: (l) => out.push(l),
      stderr: (l) => out.push(l),
      input: gatedInput(),
    });

    await new Promise((r) => setTimeout(r, 0));
    emit?.({
      type: "session.event",
      sessionId: "s-1",
      seq: 1,
      ts: "T",
      event: { kind: "approval_resolved", data: { requestId: "r-1", userId: "u-2", name: "Bob", decision: "allow", scope: "once" } },
    });
    endInput();
    await run;

    expect(out.some((l) => l.includes("Bob") && /approved/i.test(l))).toBe(true);
  });
});
```

(This test assumes the 3b `lock` field on `RunSessionOptions`; if 3b is not merged, drop `lock: false`. Ensure `ClientCommandMsg`/`DaemonEventMsg`/`TransportClient` imports are present.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadre exec vitest run src/session-client.test.ts`
Expected: FAIL — `approval_resolved` is not rendered.

- [ ] **Step 3: Render approval_resolved in the event handler**

In `packages/cli/src/session-client.ts`, inside the `client.onEvent` handler, the `session.event` branch reads `kind`/`data`. Add an `approval_resolved` render before the existing `error`/else output (after the `permission_request` block):

```ts
    if (kind === "approval_resolved") {
      const verb = d.decision === "allow" ? "approved" : "denied";
      stdout(`${String(d.name ?? d.userId ?? "?")} ${verb} ${String(d.requestId ?? "")}`);
      return;
    }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadre exec vitest run src/session-client.test.ts`
Expected: PASS.

- [ ] **Step 5: Run the full CLI suite + typecheck**

Run: `pnpm --filter cadre test && pnpm --filter cadre typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/session-client.ts packages/cli/src/session-client.test.ts
git commit -m "feat(cli): render approval_resolved (who approved/denied) in session output"
```

---

## Task 7: Multi-viewer approval end-to-end (two clients, one daemon)

**Files:**
- Test: `packages/client/src/approval.e2e.test.ts` (create)

The spec's acceptance test: two real clients against one in-process daemon, proving attribution, idempotency, and replay-on-attach. Uses a `FakeAdapter` scripted to emit a `permission_request`.

- [ ] **Step 1: Write the test**

Create `packages/client/src/approval.e2e.test.ts`:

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

function resolvedIn(store: ReturnType<typeof createSessionStore>, sessionId: string, requestId: string) {
  return (store.getState().transcripts.get(sessionId) ?? []).find(
    (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === requestId,
  );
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

describe("multi-viewer approval end-to-end", () => {
  it("attributes the decision, ignores the loser, and replays for late-joiners", async () => {
    // Scripted adapter emits one permission_request when the session starts.
    const fake = new FakeAdapter({
      scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }],
    });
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
    await waitFor(() => bob.store.getState().sessions.has(sessionId));

    alice.controller.openSession(sessionId);
    bob.controller.openSession(sessionId);

    // Both viewers see the pending permission_request.
    await waitFor(() =>
      (bob.store.getState().transcripts.get(sessionId) ?? []).some((e) => e.event.kind === "permission_request"),
    );

    // Alice approves; both clients see the resolution attributed to Alice.
    alice.controller.decide(sessionId, "r-1", "allow");
    await waitFor(() => !!resolvedIn(bob.store, sessionId, "r-1"));
    const ev = resolvedIn(alice.store, sessionId, "r-1");
    expect(ev && (ev.event.data as { name: string; decision: string })).toMatchObject({ name: "Alice", decision: "allow" });

    // Bob's late duplicate decision is ignored — still exactly one approval_resolved.
    bob.controller.decide(sessionId, "r-1", "deny");
    await new Promise((r) => setTimeout(r, 50));
    const count = (bob.store.getState().transcripts.get(sessionId) ?? []).filter(
      (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === "r-1",
    ).length;
    expect(count).toBe(1);

    // A late-joiner replays the resolution on attach.
    const carol = makeClient(url, "u-c", "Carol");
    await carol.controller.connect();
    carol.controller.openSession(sessionId);
    await waitFor(() => !!resolvedIn(carol.store, sessionId, "r-1"));
    expect((resolvedIn(carol.store, sessionId, "r-1")!.event.data as { name: string }).name).toBe("Alice");
  });
});
```

(If the `FakeAdapter` scripted-event shape differs from `{ kind, data }`, match the existing `FakeAdapter` usage in the repo's other e2e/adapter tests.)

- [ ] **Step 2: Run the test**

Run: `pnpm --filter @cadre/client exec vitest run src/approval.e2e.test.ts`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/approval.e2e.test.ts
git commit -m "test(desktop): multi-viewer approval attribution, idempotency, and replay end-to-end"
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

Open the same tool-using session in two browser windows (or one window + a CLI viewer). Trigger a permission prompt; confirm both windows show it. Approve in one; confirm the other collapses to "✓ Approved by <name>" (not live buttons), and the transcript shows the attributed resolution line. Confirm a second approve attempt in the other window has no additional effect.

Run (two terminals):
`pnpm dev:daemon`
`pnpm dev:gui:web`

If you cannot run the GUI in this environment, state that explicitly rather than claiming the UI works.

---

## Self-Review Notes

- **Spec coverage:** `approval_resolved` kind + data (Task 1) · attributed decision from `ctx` with `userId` fallback (Task 3) · idempotent first-wins by `requestId` (Task 3, e2e Task 7) · in-memory audit map + replayable event (Tasks 2, 3) · cleanup on stop (Task 3) · transcript render (Task 4) · prompt collapses to decided badge (Task 5) · CLI render (Task 6) · routing unchanged (no transport/broadcast change made) · late-joiner replay (Task 7).
- **Out of scope (do not implement):** role-based authorization (3d), persistent append-only audit log (Phase 6), async/HumanLayer fallback (3e), server-side targeted routing, session-scope grant memory in the daemon.
- **Type consistency:** `ApprovalResolvedData` `{ requestId, userId, name, decision, scope }` used identically in protocol, `Session.emitApprovalResolved`, manager `decision`, transcript/prompt render, CLI, and e2e assertions. The daemon audit record `{ by: Viewer; decision; ts }` is internal (not on the wire); the wire/event uses the flattened `{ userId, name }` from `by`. `decision(command, ctx)` is the only changed daemon signature; `handle` is the sole caller. `PermissionPrompt`'s new optional `resolution?: { name; decision }` prop matches what `SessionPanel` computes.
```
