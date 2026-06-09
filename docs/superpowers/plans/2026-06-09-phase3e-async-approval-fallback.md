# Phase 3e — Async approval fallback (HumanLayer-ready) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a permission_request has no viewers, escalate it (after a grace delay) to a pluggable ContactChannel and inject the out-of-band decision through 3c's resolution path.

**Architecture:** A `ContactChannel` interface in `cadred` plus an in-memory fake. `SessionManager` detects a `permission_request` on an app-managed session, arms a grace timer, and — if still unresolved and unviewed when it fires — calls `contactChannel.requestApproval(...)`; the returned decision flows through the shared `resolveDecision(...)` (3c), attributed to the external approver and idempotent against any in-app decision. Default-off (no channel configured = today's behavior). The real HumanLayer/Slack adapter + inbound delivery is a follow-up behind the interface.

**Tech Stack:** TypeScript, Zod (protocol — unchanged), Vitest, pnpm workspaces.

**Spec:** `docs/superpowers/specs/2026-06-09-phase3e-async-approval-fallback-design.md`

---

## Preconditions (3a merged; 3c + 3d assumed built)

- **3a** (merged): the `SessionManager` `connections` registry; `Viewer` type.
- **3c** (assumed built): `Session.emitApprovalResolved`; the per-session `resolved` map
  (`Map<sessionId, Map<requestId, …>>`); the `approval_resolved` `EventKind`; the idempotent,
  attributed decision path. **3e relies on a shared `resolveDecision({ sessionId, requestId,
  decision, scope, by })` method.** If your merged 3c kept that logic inline in
  `decision(command, ctx)`, Task 2 Step 3a extracts it.
- **3d** (assumed built): roles exist; external injections deliberately bypass them.

Independent of 3b. If 3c is not built, stop and implement it first.

---

## File Structure

- `packages/daemon/src/contact-channel.ts` — new; `ContactChannel`/`ApprovalContext`/`ChannelDecision` interfaces + `InMemoryContactChannel`.
- `packages/daemon/src/index.ts` — export the new module.
- `packages/daemon/src/manager.ts` — `resolveDecision` (shared); escalation deps/fields; detect on `permission_request`; `scheduleEscalation`/`escalate`/`hasViewers`/`isResolved`/`cancelEscalation`; cleanup in `stop`.
- `packages/daemon/src/manager.escalation.test.ts` — new; escalation tests with the fake channel + injected timer.

(No `host.ts` change: `contactChannel` stays undefined by default, so production is unchanged. No client/CLI change: an external approval renders via 3c's `approval_resolved`.)

---

## Task 1: ContactChannel interface + in-memory fake

**Files:**
- Create: `packages/daemon/src/contact-channel.ts`
- Modify: `packages/daemon/src/index.ts`

(The fake is exercised by Task 2's manager tests; no standalone test.)

- [ ] **Step 1: Create the module**

Create `packages/daemon/src/contact-channel.ts`:

```ts
import type { Viewer } from "@cadre/protocol";

/** Context delivered to an out-of-band approver. */
export interface ApprovalContext {
  sessionId: string;
  requestId: string;
  tool?: string;
  cwd?: string;
  vendor?: string;
}

/** An out-of-band approval answer. `approver` is synthetic (not a connected client). */
export interface ChannelDecision {
  decision: "allow" | "deny";
  approver: Viewer; // e.g. { userId: "humanlayer:alice@co", name: "Alice (Slack)" }
}

/** Routes an approval to an external destination (Slack/email via HumanLayer in prod). */
export interface ContactChannel {
  /** Resolve when an engineer responds, or undefined on timeout/error (leave pending). */
  requestApproval(ctx: ApprovalContext): Promise<ChannelDecision | undefined>;
  /** Optional: stop waiting because the request was resolved in-app first. */
  cancel?(requestId: string): void;
}

/** In-memory ContactChannel for tests/dev: records requests; the test resolves them. */
export class InMemoryContactChannel implements ContactChannel {
  readonly requests: ApprovalContext[] = [];
  readonly canceled: string[] = [];
  private readonly pending = new Map<string, (d: ChannelDecision | undefined) => void>();

  requestApproval(ctx: ApprovalContext): Promise<ChannelDecision | undefined> {
    this.requests.push(ctx);
    return new Promise((resolve) => this.pending.set(ctx.requestId, resolve));
  }

  cancel(requestId: string): void {
    this.canceled.push(requestId);
    const resolve = this.pending.get(requestId);
    if (resolve) {
      this.pending.delete(requestId);
      resolve(undefined);
    }
  }

  /** Test helper: deliver an out-of-band answer for a pending request. */
  answer(requestId: string, decision: "allow" | "deny", approver: Viewer): void {
    const resolve = this.pending.get(requestId);
    if (resolve) {
      this.pending.delete(requestId);
      resolve({ decision, approver });
    }
  }

  wasRequested(requestId: string): boolean {
    return this.requests.some((r) => r.requestId === requestId);
  }
}
```

- [ ] **Step 2: Export from the package index**

In `packages/daemon/src/index.ts`, add:

```ts
export { InMemoryContactChannel } from "./contact-channel.js";
export type { ContactChannel, ApprovalContext, ChannelDecision } from "./contact-channel.js";
```

- [ ] **Step 3: Typecheck**

Run: `pnpm --filter cadred typecheck`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add packages/daemon/src/contact-channel.ts packages/daemon/src/index.ts
git commit -m "feat(cadred): add ContactChannel interface and in-memory fake for async approvals"
```

---

## Task 2: SessionManager — escalate unviewed prompts to the channel

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.escalation.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `packages/daemon/src/manager.escalation.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { DaemonEventMsg, Viewer } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { InMemoryContactChannel } from "./contact-channel.js";

const flush = () => new Promise((r) => setTimeout(r, 10));
const APPROVER: Viewer = { userId: "humanlayer:alice@co", name: "Alice (Slack)" };
function ctxFor(connectionId: string, identity?: { userId: string; name: string }): ReplyContext {
  return { connectionId, identity, reply: () => {} };
}
function resolvedEvents(out: DaemonEventMsg[]) {
  return out.filter((e) => e.type === "session.event" && e.event.kind === "approval_resolved");
}

// A manual timer harness so escalation fires deterministically.
function timerHarness() {
  const timers: Array<{ cb: () => void; canceled: boolean }> = [];
  const scheduleTimeout = (cb: () => void) => {
    const t = { cb, canceled: false };
    timers.push(t);
    return () => {
      t.canceled = true;
    };
  };
  const fire = () => {
    for (const t of timers) if (!t.canceled) t.cb();
  };
  return { scheduleTimeout, fire };
}

async function managerWithChannel(opts: { channel?: InMemoryContactChannel; scheduleTimeout?: (cb: () => void, ms: number) => () => void } = {}) {
  const fake = new FakeAdapter({ scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }] });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({
    registry,
    newId: () => "s-1",
    now: () => "2026-06-09T00:00:00.000Z",
    contactChannel: opts.channel,
    escalationGraceMs: 30_000,
    scheduleTimeout: opts.scheduleTimeout,
  });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } }, ctxFor("c-a", { userId: "u-a", name: "Alice" }));
  await flush();
  return { mgr, out };
}

describe("SessionManager escalation", () => {
  it("escalates an unviewed prompt after the grace timer and injects the channel decision", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr, out } = await managerWithChannel({ channel, scheduleTimeout });
    void mgr;
    fire();
    await flush();
    expect(channel.wasRequested("r-1")).toBe(true);
    channel.answer("r-1", "allow", APPROVER);
    await flush();
    const ev = resolvedEvents(out).at(-1);
    expect(ev?.type === "session.event" && (ev.event.data as { name: string; decision: string })).toMatchObject({ name: "Alice (Slack)", decision: "allow" });
  });

  it("does not escalate when a viewer is attached at fire time", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr } = await managerWithChannel({ channel, scheduleTimeout });
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxFor("c-b", { userId: "u-b", name: "Bob" }));
    fire();
    await flush();
    expect(channel.wasRequested("r-1")).toBe(false);
  });

  it("cancels escalation when an in-app decision resolves the request first", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr } = await managerWithChannel({ channel, scheduleTimeout });
    // In-app decision (3c) resolves r-1 before the grace timer fires.
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-a", decision: "allow", scope: "once" },
      ctxFor("c-a", { userId: "u-a", name: "Alice" }),
    );
    await flush();
    fire();
    await flush();
    expect(channel.wasRequested("r-1")).toBe(false);
    expect(channel.canceled).toContain("r-1");
  });

  it("never escalates when no channel is configured", async () => {
    const { scheduleTimeout, fire } = timerHarness();
    const { out } = await managerWithChannel({ channel: undefined, scheduleTimeout });
    fire();
    await flush();
    expect(resolvedEvents(out).length).toBe(0);
  });

  it("does not escalate after the session is stopped", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const { mgr } = await managerWithChannel({ channel, scheduleTimeout });
    await mgr.stop("s-1");
    fire();
    await flush();
    expect(channel.wasRequested("r-1")).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred exec vitest run src/manager.escalation.test.ts`
Expected: FAIL — `SessionManagerDeps` has no `contactChannel`/`escalationGraceMs`/`scheduleTimeout`; no escalation logic.

- [ ] **Step 3a: Ensure 3c's resolution is shared as `resolveDecision`**

In `packages/daemon/src/manager.ts`, confirm 3c exposes a private `resolveDecision`. If 3c left
the logic inline in `decision`, refactor: add this method and call it from `decision`.

```ts
  /** Idempotent first-wins resolution of a permission request (shared by the client
   * decision path and the async ContactChannel injection). Returns true if THIS call
   * resolved it. Skips role checks — callers gate as appropriate. */
  private resolveDecision(p: {
    sessionId: string;
    requestId: string;
    decision: "allow" | "deny";
    scope: "once" | "session";
    by: Viewer;
  }): boolean {
    const session = this.sessions.get(p.sessionId);
    if (!session) return false;
    const perSession = this.resolved.get(p.sessionId) ?? new Map<string, { by: Viewer; decision: "allow" | "deny"; ts: string }>();
    if (perSession.has(p.requestId)) return false;
    perSession.set(p.requestId, { by: p.by, decision: p.decision, ts: this.now() });
    this.resolved.set(p.sessionId, perSession);
    void session.respondPermission(p.requestId, p.decision, p.scope);
    session.emitApprovalResolved({ requestId: p.requestId, userId: p.by.userId, name: p.by.name, decision: p.decision, scope: p.scope });
    this.cancelEscalation(p.requestId);
    return true;
  }
```

In 3c's `decision(command, ctx)`, replace the inline resolution (the `respondPermission` +
`emitApprovalResolved` block) with, after the existing guards/role check:

```ts
    this.resolveDecision({
      sessionId: command.sessionId,
      requestId: command.requestId,
      decision: command.decision,
      scope: command.scope,
      by: ctx.identity ?? { userId: command.userId, name: command.userId },
    });
```

(If your 3c already has `resolveDecision`, only add the `this.cancelEscalation(p.requestId)` line.)

- [ ] **Step 3b: Add escalation deps + fields + ContactChannel import**

Add the import near the top:

```ts
import type { ContactChannel, ApprovalContext } from "./contact-channel.js";
```

Extend `SessionManagerDeps`:

```ts
export interface SessionManagerDeps {
  registry: AdapterRegistry;
  newId?: () => string;
  now?: () => string;
  contactChannel?: ContactChannel;
  escalationGraceMs?: number;
  scheduleTimeout?: (cb: () => void, ms: number) => () => void;
}
```

Add fields (after the 3c `resolved` map):

```ts
  private readonly contactChannel?: ContactChannel;
  private readonly escalationGraceMs: number;
  private readonly scheduleTimeout: (cb: () => void, ms: number) => () => void;
  // requestId -> pending escalation. Cleared on resolution (cancelEscalation) or session stop.
  private readonly escalations = new Map<string, { sessionId: string; cancelTimer: () => void }>();
```

Initialize in the constructor:

```ts
    this.contactChannel = deps.contactChannel;
    this.escalationGraceMs = deps.escalationGraceMs ?? 30_000;
    this.scheduleTimeout =
      deps.scheduleTimeout ??
      ((cb, ms) => {
        const t = setTimeout(cb, ms);
        return () => clearTimeout(t);
      });
```

- [ ] **Step 3c: Detect permission_request in the per-session emit wrapper**

In `register`, replace the emit callback passed to `new Session(...)` with one that schedules an
escalation for app-managed permission prompts:

```ts
      (e) => {
        if (e.type === "session.event" && e.sessionId === sessionId) {
          summary.lastSeq = e.seq;
          if (this.contactChannel && summary.class === "app-managed" && e.event.kind === "permission_request") {
            const data = (e.event.data ?? {}) as { requestId?: string };
            if (data.requestId) {
              const d = (e.event.data ?? {}) as { tool?: string };
              this.scheduleEscalation(sessionId, data.requestId, d.tool, summary.cwd, summary.vendor);
            }
          }
        }
        this.emit(e);
      },
```

- [ ] **Step 3d: Add the escalation methods**

Add these private methods (place them near `resolveDecision`):

```ts
  private scheduleEscalation(sessionId: string, requestId: string, tool: string | undefined, cwd: string, vendor: string): void {
    if (this.escalations.has(requestId)) return;
    const cancelTimer = this.scheduleTimeout(() => {
      this.escalations.delete(requestId);
      void this.escalate({ sessionId, requestId, tool, cwd, vendor });
    }, this.escalationGraceMs);
    this.escalations.set(requestId, { sessionId, cancelTimer });
  }

  private async escalate(ctx: ApprovalContext): Promise<void> {
    if (!this.contactChannel) return;
    if (!this.sessions.has(ctx.sessionId)) return;
    if (this.isResolved(ctx.sessionId, ctx.requestId)) return;
    if (this.hasViewers(ctx.sessionId)) return;
    const result = await this.contactChannel.requestApproval(ctx);
    if (!result) return;
    this.resolveDecision({
      sessionId: ctx.sessionId,
      requestId: ctx.requestId,
      decision: result.decision,
      scope: "once",
      by: result.approver,
    });
  }

  private isResolved(sessionId: string, requestId: string): boolean {
    return this.resolved.get(sessionId)?.has(requestId) ?? false;
  }

  private hasViewers(sessionId: string): boolean {
    for (const conn of this.connections.values()) if (conn.sessions.has(sessionId)) return true;
    return false;
  }

  private cancelEscalation(requestId: string): void {
    const pending = this.escalations.get(requestId);
    if (!pending) return;
    pending.cancelTimer();
    this.escalations.delete(requestId);
    this.contactChannel?.cancel?.(requestId);
  }
```

- [ ] **Step 3e: Clean up escalations on stop**

In `stop`, after the 3c `this.resolved.delete(sessionId);`, add:

```ts
    for (const [requestId, pending] of this.escalations) {
      if (pending.sessionId !== sessionId) continue;
      pending.cancelTimer();
      this.escalations.delete(requestId);
    }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred exec vitest run src/manager.escalation.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Run the full daemon suite + typecheck**

Run: `pnpm --filter cadred test && pnpm --filter cadred typecheck`
Expected: PASS — existing manager/session/approval tests still green (the `decision` refactor is
behavior-preserving). No type errors.

- [ ] **Step 6: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.escalation.test.ts
git commit -m "feat(cadred): escalate unviewed permission prompts to a ContactChannel after a grace delay"
```

---

## Task 3: Full verification sweep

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

- [ ] **Step 4: Confirm default-off behavior**

No GUI step (3e has no client surface). Confirm that with no `contactChannel` configured in
`packages/cli/src/host.ts` (unchanged), the daemon never schedules escalations — covered by the
"never escalates when no channel is configured" test in Task 2. State that the real
HumanLayer/Slack adapter + inbound delivery remain a documented follow-up.

---

## Self-Review Notes

- **Spec coverage:** `ContactChannel`/`ApprovalContext`/`ChannelDecision` + fake (Task 1) · detect
  app-managed `permission_request` (Task 2 §3c) · grace timer (Task 2 §3d `scheduleEscalation`) ·
  escalate only if unresolved + unviewed (Task 2 `escalate`/`isResolved`/`hasViewers`) · inject via
  shared idempotent `resolveDecision` attributed to the approver (Task 2 §3a) · cancel on in-app
  resolution (`cancelEscalation`) · default-off (`contactChannel` undefined) · cleanup on stop
  (Task 2 §3e).
- **Out of scope (do not implement):** real HumanLayer SDK adapter, inbound webhook/poll transport,
  channel config/credentials schema, escalation chains/retries, the client "will escalate" hint,
  channel authentication (Phase 6). No `host.ts` wiring beyond the default-undefined behavior.
- **Type consistency:** `ContactChannel.requestApproval(ApprovalContext) => Promise<ChannelDecision | undefined>`
  and `cancel(requestId)` used identically in the interface, `InMemoryContactChannel`, and the
  manager. `resolveDecision({ sessionId, requestId, decision, scope, by: Viewer })` is the single
  resolution core shared by 3c's `decision` and 3e's `escalate`; it calls `cancelEscalation`.
  `scheduleTimeout(cb, ms) => cancel` matches between the dep default and the test harness.
  `escalations` is keyed by `requestId` with the `sessionId` stored for stop-cleanup.
```
