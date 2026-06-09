# Phase 3d — Roles (owner / collaborator / observer) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-session roles (owner/collaborator/observer) so the daemon enforces — best-effort — who may write and approve, and surfaces each viewer's role in presence.

**Architecture:** Per-session, in-memory role grants in `SessionManager`. The spawner (and taker-over) is the owner; everyone else defaults to collaborator; the owner can `role.grant` any user a role. `session.input`, `permission.decision`, and `session.takeover` reject observers with an error replied to the requester only. Roles ride the existing `presence` event by stamping an effective `role` on each viewer entry. This is an advisory coordination guardrail — `userId` is self-asserted until relay auth (Phase 6).

**Tech Stack:** TypeScript, Zod (protocol schemas), `ws` (transport — unchanged), Zustand (client store), React (client UI), Vitest (tests), pnpm workspaces.

**Spec:** `docs/superpowers/specs/2026-06-09-phase3d-roles-design.md`

---

## Preconditions (3a is merged)

3a is implemented as of 2026-06-09. This plan builds on the merged code:

- `@cadre/protocol`: `Viewer { userId, name }`, the `Presence` event with `viewers: Viewer[]`.
- `cadred` `SessionManager`: the `connections` registry, `emitPresence(sessionId)`, the
  module-level `identityOf(ctx): Viewer` helper, `handle(command, ctx)` with a default ctx of
  `{ connectionId: "direct", reply: () => {} }`, and `input(command, ctx)`/`attach(command, ctx)`
  already taking `ctx`.
- `@cadre/client`: store `presence: Map<string, Viewer[]>` + a `presence` `applyEvent` case;
  `SessionPanel` renders a presence bar and has the `controller`/`useSessionState` wiring.

Independent of 3b (turn) and 3c (approval), which are plan-only.

**Compatibility note:** to avoid breaking the merged 3a presence tests, `role` is **optional** on
the new `PresenceViewer`. The daemon always populates it; clients default a missing role to
`collaborator`.

---

## File Structure

- `packages/protocol/src/primitives.ts` — add `Role`.
- `packages/protocol/src/commands.ts` — add `RoleGrant`; extend `ClientCommand`.
- `packages/protocol/src/events.ts` — add `PresenceViewer`; widen `Presence.viewers`.
- `packages/protocol/src/roles.test.ts` — new; schema tests.
- `packages/daemon/src/manager.ts` — roles map; `effectiveRole`/`setRole`/`replyError`; ctx into spawn/decision/takeover; owner recording; observer enforcement; `roleGrant`; role-stamped presence; cleanup.
- `packages/daemon/src/manager.roles.test.ts` — new; role tests.
- `packages/client/src/store/store.ts` — widen `presence` value type to `PresenceViewer[]`.
- `packages/client/src/store/store.test.ts` — add a presence-with-role test.
- `packages/client/src/store/controller.ts` — add `grantRole`.
- `packages/client/src/components/SessionPanel.tsx` — show roles, owner controls, observer disabling.
- `packages/client/src/roles.e2e.test.ts` — new; two-client role enforcement e2e.

(No CLI changes: observer rejections already surface via the CLI's existing `error`-event
rendering; CLI role *display* is deferred — the CLI has no presence UI. See Self-Review.)

---

## Task 1: Protocol — Role, role.grant, PresenceViewer

**Files:**
- Modify: `packages/protocol/src/primitives.ts`
- Modify: `packages/protocol/src/commands.ts`
- Modify: `packages/protocol/src/events.ts`
- Test: `packages/protocol/src/roles.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `packages/protocol/src/roles.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { ClientCommand, DaemonEvent, Role, RoleGrant, PresenceViewer } from "./index.js";

describe("phase 3d role schemas", () => {
  it("Role parses the three roles", () => {
    expect(Role.options).toEqual(["owner", "collaborator", "observer"]);
  });

  it("parses role.grant and accepts it in the command union", () => {
    const cmd = { type: "role.grant", sessionId: "s-1", userId: "u-2", role: "observer" };
    expect(RoleGrant.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd)).toEqual(cmd);
  });

  it("PresenceViewer parses with and without a role (role is optional)", () => {
    expect(PresenceViewer.parse({ userId: "u-1", name: "Alice", role: "owner" })).toEqual({ userId: "u-1", name: "Alice", role: "owner" });
    expect(PresenceViewer.parse({ userId: "u-1", name: "Alice" })).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("a presence event with role-bearing viewers parses + is in the event union", () => {
    const ev = { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Alice", role: "owner" }] };
    expect(DaemonEvent.parse(ev)).toEqual(ev);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol exec vitest run src/roles.test.ts`
Expected: FAIL — `Role`, `RoleGrant`, `PresenceViewer` are not exported.

- [ ] **Step 3a: Add the `Role` primitive**

In `packages/protocol/src/primitives.ts`, after the `Timestamp` line, add:

```ts
export const Role = z.enum(["owner", "collaborator", "observer"]);
export type Role = z.infer<typeof Role>;
```

- [ ] **Step 3b: Add the `role.grant` command**

In `packages/protocol/src/commands.ts`, add `Role` to the primitives import:

```ts
import {
  Vendor,
  SessionId,
  UserId,
  MachineId,
  RequestId,
  ClientMsgId,
  DisplayName,
  Role,
} from "./primitives.js";
```

Add this schema before the `ClientCommand` union (after `SessionDetach`):

```ts
export const RoleGrant = z.object({
  type: z.literal("role.grant"),
  sessionId: SessionId,
  userId: UserId,
  role: Role,
});
export type RoleGrantMsg = z.infer<typeof RoleGrant>;
```

Extend the union to include it:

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
  RoleGrant,
]);
export type ClientCommandMsg = z.infer<typeof ClientCommand>;
```

- [ ] **Step 3c: Add `PresenceViewer` and widen `Presence.viewers`**

In `packages/protocol/src/events.ts`, add `Role` to the primitives import:

```ts
import { SessionId, MachineId, Timestamp, Vendor, UserId, DisplayName, Role } from "./primitives.js";
```

After the existing `Viewer` schema, add `PresenceViewer` and change `Presence` to use it:

```ts
export const PresenceViewer = Viewer.extend({ role: Role.optional() });
export type PresenceViewer = z.infer<typeof PresenceViewer>;

export const Presence = z.object({
  type: z.literal("presence"),
  sessionId: SessionId,
  viewers: z.array(PresenceViewer),
});
export type PresenceMsg = z.infer<typeof Presence>;
```

(`role` is optional so existing role-less presence emitters/tests still type-check; the daemon
always sets it — Task 2.)

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol exec vitest run src/roles.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Typecheck the package**

Run: `pnpm --filter @cadre/protocol typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/src/primitives.ts packages/protocol/src/commands.ts packages/protocol/src/events.ts packages/protocol/src/roles.test.ts
git commit -m "feat(protocol): add Role, role.grant command, and role-bearing PresenceViewer"
```

---

## Task 2: Daemon — role grants, enforcement, owner recording, role-stamped presence

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.roles.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `packages/daemon/src/manager.roles.test.ts`:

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
function ctxWith(connectionId: string, identity: { userId: string; name: string }, sink?: DaemonEventMsg[]): ReplyContext {
  return { connectionId, identity, reply: (e) => sink?.push(e) };
}
function presenceFor(out: DaemonEventMsg[]): PresenceMsg[] {
  return out.filter((e): e is PresenceMsg => e.type === "presence");
}

// Alice (c-a) spawns and is therefore the owner; the spawned session is "s-1".
async function ownedSession(): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const fake = new FakeAdapter({ scripted: [] });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "2026-06-09T00:00:00.000Z" });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
  await flush();
  return { mgr, out };
}

describe("SessionManager roles — presence + ownership", () => {
  it("stamps the spawner as owner and others as collaborator in presence", async () => {
    const { mgr, out } = await ownedSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxWith("c-b", { userId: "u-b", name: "Bob" }));
    expect(presenceFor(out).at(-1)?.viewers).toEqual([
      { userId: "u-a", name: "Alice", role: "owner" },
      { userId: "u-b", name: "Bob", role: "collaborator" },
    ]);
  });
});

describe("SessionManager roles — enforcement", () => {
  it("lets a default collaborator send (no error reply)", async () => {
    const { mgr } = await ownedSession();
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-b", text: "hi", clientMsgId: "m-1" },
      ctxWith("c-b", { userId: "u-b", name: "Bob" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(false);
  });

  it("rejects an observer's input with an error to the requester only (no broadcast)", async () => {
    const { mgr, out } = await ownedSession();
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-b", role: "observer" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    const replies: DaemonEventMsg[] = [];
    const broadcastBefore = out.length;
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-b", text: "hi", clientMsgId: "m-2" },
      ctxWith("c-b", { userId: "u-b", name: "Bob" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
    // No user_message and no broadcast error were emitted for the rejected input.
    expect(out.slice(broadcastBefore).some((e) => e.type === "session.event" && (e.event.kind === "user_message" || e.event.kind === "error"))).toBe(false);
  });

  it("rejects an observer's permission decision", async () => {
    const { mgr } = await ownedSession();
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-b", role: "observer" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-b", decision: "allow", scope: "once" },
      ctxWith("c-b", { userId: "u-b", name: "Bob" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
  });
});

describe("SessionManager roles — granting", () => {
  it("rejects a grant from a non-owner", async () => {
    const { mgr, out } = await ownedSession();
    const replies: DaemonEventMsg[] = [];
    const before = presenceFor(out).length;
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-a", role: "observer" }, ctxWith("c-b", { userId: "u-b", name: "Bob" }, replies));
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
    expect(presenceFor(out).length).toBe(before); // no presence re-emit
  });

  it("an owner grant re-emits presence with the new role", async () => {
    const { mgr, out } = await ownedSession();
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, ctxWith("c-b", { userId: "u-b", name: "Bob" }));
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-b", role: "observer" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    expect(presenceFor(out).at(-1)?.viewers).toEqual([
      { userId: "u-a", name: "Alice", role: "owner" },
      { userId: "u-b", name: "Bob", role: "observer" },
    ]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred exec vitest run src/manager.roles.test.ts`
Expected: FAIL — `role.grant` unhandled; presence viewers have no `role`; observers are not rejected.

- [ ] **Step 3a: Imports + roles field**

In `packages/daemon/src/manager.ts`, add `PresenceViewer` and `Role` to the protocol type import:

```ts
import type { ClientCommandMsg, DaemonEventMsg, PresenceViewer, Role, SessionClass, SessionSummary, Vendor, Viewer } from "@cadre/protocol";
```

Add the roles field after `connections`:

```ts
  // sessionId -> userId -> role. Only explicit grants are stored; absence = collaborator
  // (the default). The spawner/taker-over is recorded as owner. Per-session, in-memory,
  // dropped in stop(). Advisory guardrail only — userId is self-asserted. See spec.
  private readonly roles = new Map<string, Map<string, Role>>();
```

- [ ] **Step 3b: Route ctx into spawn/decision/takeover and add the role.grant case**

In `handle`, update these cases:

```ts
      case "session.spawn":
        this.spawn(command, ctx);
        return;
      case "session.input":
        this.input(command, ctx);
        return;
      case "permission.decision":
        this.decision(command, ctx);
        return;
```
```ts
      case "session.takeover":
        void this.takeover(command, ctx);
        return;
      case "role.grant":
        this.roleGrant(command, ctx);
        return;
```

- [ ] **Step 3c: Add the role helpers**

Add these private methods (place them near `emitPresence`):

```ts
  private effectiveRole(sessionId: string, userId: string): Role {
    return this.roles.get(sessionId)?.get(userId) ?? "collaborator";
  }

  private setRole(sessionId: string, userId: string, role: Role): void {
    const m = this.roles.get(sessionId) ?? new Map<string, Role>();
    m.set(userId, role);
    this.roles.set(sessionId, m);
  }

  /** Reply an error to the originating connection only (does NOT broadcast). */
  private replyError(ctx: ReplyContext, sessionId: string, message: string): void {
    ctx.reply({
      type: "session.event",
      sessionId,
      seq: 0,
      ts: this.now(),
      event: { kind: "error", data: { message } },
    });
  }

  private roleGrant(command: Extract<ClientCommandMsg, { type: "role.grant" }>, ctx: ReplyContext): void {
    if (!this.sessions.has(command.sessionId)) {
      this.replyError(ctx, command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (this.effectiveRole(command.sessionId, identityOf(ctx).userId) !== "owner") {
      this.replyError(ctx, command.sessionId, "only the owner may grant roles");
      return;
    }
    this.setRole(command.sessionId, command.userId, command.role);
    this.emitPresence(command.sessionId);
  }
```

- [ ] **Step 3d: Record the owner on spawn**

Change `spawn`'s signature and record the owner once the sessionId is known:

```ts
  private spawn(command: Extract<ClientCommandMsg, { type: "session.spawn" }>, ctx: ReplyContext): void {
    const adapterId = typeof command.args.adapterId === "string" ? command.args.adapterId : undefined;
    const adapter = this.registry.resolve(command.vendor, adapterId);
    if (!adapter) {
      const resolvedId = adapterId ?? defaultIdHint(command.vendor);
      this.emitError(this.newId(), `no adapter for vendor ${command.vendor} (id ${resolvedId})`);
      return;
    }
    const sessionId = this.newId();
    this.setRole(sessionId, identityOf(ctx).userId, "owner");
    const args = command.vendor === "claude" ? { ...command.args, sessionId } : command.args;
    void this.startManaged(sessionId, adapter, {
      machineId: command.machineId, vendor: command.vendor, cwd: command.cwd, args,
    });
  }
```

- [ ] **Step 3e: Enforce on input**

In `input`, after the `human-started` guard and before computing `who`, add the observer check:

```ts
    if (this.effectiveRole(command.sessionId, identityOf(ctx).userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
```

- [ ] **Step 3f: Enforce on decision**

Change `decision`'s signature to take `ctx` and add the observer check after the `human-started` guard:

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
    if (this.effectiveRole(command.sessionId, identityOf(ctx).userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
    void session.respondPermission(command.requestId, command.decision, command.scope);
  }
```

- [ ] **Step 3g: Enforce on takeover + record the new owner**

Change `takeover`'s signature to take `ctx`. Add the observer check after the `human-started`
guard, and record the taker as owner of the new session after `newId` is created:

```ts
  private async takeover(command: Extract<ClientCommandMsg, { type: "session.takeover" }>, ctx: ReplyContext): Promise<void> {
    const summary = this.summaries.get(command.sessionId);
    if (!summary) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (summary.class !== "human-started") {
      this.emitError(command.sessionId, "session is not a read-only mirror");
      return;
    }
    if (this.effectiveRole(command.sessionId, identityOf(ctx).userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
    const resumeId = this.mirrorResumeIds.get(command.sessionId) ?? command.sessionId;
    if (this.takenOver.has(resumeId)) return; // already taken over (e.g. double-click)
    const adapter = this.registry.resolve(summary.vendor);
    if (!adapter) {
      this.emitError(command.sessionId, `no ${summary.vendor} adapter available`);
      return;
    }
    const newId = this.newId();
    this.setRole(newId, identityOf(ctx).userId, "owner");
    const args: Record<string, unknown> =
      summary.vendor === "claude"
        ? { resume: resumeId, forkSession: true, sessionId: newId }
        : { resumeThreadId: resumeId };
    this.takenOver.add(resumeId);
    await this.stop(command.sessionId);
    await this.startManaged(newId, adapter, {
      machineId: summary.machineId, vendor: summary.vendor, cwd: summary.cwd, args,
    });
  }
```

- [ ] **Step 3h: Stamp roles onto presence**

Replace `emitPresence` so each viewer carries its effective role:

```ts
  private emitPresence(sessionId: string): void {
    const seen = new Set<string>();
    const viewers: PresenceViewer[] = [];
    for (const conn of this.connections.values()) {
      if (!conn.sessions.has(sessionId)) continue;
      if (seen.has(conn.identity.userId)) continue;
      seen.add(conn.identity.userId);
      viewers.push({ ...conn.identity, role: this.effectiveRole(sessionId, conn.identity.userId) });
    }
    this.emit({ type: "presence", sessionId, viewers });
  }
```

- [ ] **Step 3i: Clean up roles on stop**

In `stop`, after `this.mirrorResumeIds.delete(sessionId);`, add:

```ts
    this.roles.delete(sessionId);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadred exec vitest run src/manager.roles.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Run the full daemon suite + typecheck**

Run: `pnpm --filter cadred test && pnpm --filter cadred typecheck`
Expected: PASS. Note: existing presence tests now see a `role` field on viewers. If any assert
exact viewer equality **without** `role`, update those expectations to include
`role: "collaborator"` (or `"owner"` for a spawner) — the daemon now always stamps it.

- [ ] **Step 6: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.roles.test.ts
git commit -m "feat(cadred): per-session roles — owner on spawn, observer enforcement, role.grant, role-stamped presence"
```

---

## Task 3: Client store — widen presence to PresenceViewer

**Files:**
- Modify: `packages/client/src/store/store.ts`
- Test: `packages/client/src/store/store.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/client/src/store/store.test.ts`:

```ts
describe("phase 3d presence roles", () => {
  it("preserves the role on presence viewers", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [
        { userId: "u-1", name: "Alice", role: "owner" },
        { userId: "u-2", name: "Bob", role: "observer" },
      ],
    });
    expect(store.getState().presence.get("s-1")).toEqual([
      { userId: "u-1", name: "Alice", role: "owner" },
      { userId: "u-2", name: "Bob", role: "observer" },
    ]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails (type) or passes (runtime)**

Run: `pnpm --filter @cadre/client exec vitest run src/store/store.test.ts`
Expected: the test runs, but `pnpm --filter @cadre/client typecheck` (Step 4) fails until the
`presence` value type is widened to carry `role`.

- [ ] **Step 3: Widen the presence type**

In `packages/client/src/store/store.ts`, change the protocol import to use `PresenceViewer`:

```ts
import type { DaemonEventMsg, SessionEventMsg, SessionSummary, PresenceViewer } from "@cadre/protocol";
```

Change the `presence` field type in `SessionState`:

```ts
  presence: Map<string, PresenceViewer[]>;
```

(The `presence` `applyEvent` case is unchanged — it stores `event.viewers` as-is.)

- [ ] **Step 4: Run test + typecheck**

Run: `pnpm --filter @cadre/client exec vitest run src/store/store.test.ts && pnpm --filter @cadre/client typecheck`
Expected: PASS; no type errors.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts
git commit -m "feat(desktop): carry role on presence viewers in the client store"
```

---

## Task 4: Client controller — grantRole

**Files:**
- Modify: `packages/client/src/store/controller.ts`

(Exercised by the Task 6 e2e.)

- [ ] **Step 1: Add to the Controller interface + import Role**

In `packages/client/src/store/controller.ts`, change the import and extend the interface:

```ts
import type { Role, Vendor } from "@cadre/protocol";
```
```ts
  takeover(sessionId: string): void;
  grantRole(sessionId: string, userId: string, role: Role): void;
```

- [ ] **Step 2: Implement the method**

In the returned controller object, add (after `takeover`):

```ts
    grantRole(sessionId, userId, role) {
      engine.send({ type: "role.grant", sessionId, userId, role });
    },
```

- [ ] **Step 3: Typecheck**

Run: `pnpm --filter @cadre/client typecheck`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/store/controller.ts
git commit -m "feat(desktop): add grantRole controller method"
```

---

## Task 5: Client UI — role display, owner controls, observer disabling

**Files:**
- Modify: `packages/client/src/components/SessionPanel.tsx`

(UI verified manually; the data path is covered by Task 6.)

- [ ] **Step 1: Compute my role + add the selectors**

In `packages/client/src/components/SessionPanel.tsx`, after the `viewers` selector, add:

```ts
  const myUserId = useSessionState((s) => s.userId);
  const myRole = viewers.find((v) => v.userId === myUserId)?.role ?? "collaborator";
  const amOwner = myRole === "owner";
  const isObserver = myRole === "observer";
```

- [ ] **Step 2: Show roles + owner controls in the presence bar**

Replace the presence-bar block (the `{viewers.length > 0 ? ( … ) : null}` expression) with one
that labels each viewer's role and, for the owner, offers role controls on other viewers:

```tsx
      {viewers.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground">
          <span>Viewing:</span>
          {viewers.map((v) => {
            const role = v.role ?? "collaborator";
            return (
              <span key={v.userId} className="inline-flex items-center gap-1">
                <span
                  title={`${v.name} — ${role}`}
                  className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium text-foreground"
                >
                  {v.name.slice(0, 2).toUpperCase()}
                </span>
                <span>{role === "owner" ? "★" : role === "observer" ? "👁" : ""}</span>
                {amOwner && v.userId !== myUserId ? (
                  <select
                    aria-label={`role for ${v.name}`}
                    className="rounded border border-border bg-background px-1 text-[10px]"
                    value={role}
                    onChange={(e) => controller.grantRole(sessionId, v.userId, e.target.value as "owner" | "collaborator" | "observer")}
                  >
                    <option value="owner">owner</option>
                    <option value="collaborator">collaborator</option>
                    <option value="observer">observer</option>
                  </select>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : null}
```

- [ ] **Step 3: Disable approve + composer for observers**

In the permission block, add an observer branch (before the live `PermissionPrompt`), so an
observer sees a note instead of approve/deny buttons:

```tsx
        ) : readOnly ? (
          <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
            Read-only mirror — permission decisions are made where this session was started.
          </div>
        ) : isObserver ? (
          <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
            Observer role — approvals are made by collaborators or the owner.
          </div>
        ) : (
          <PermissionPrompt
            requestId={String(pendingData.requestId ?? "")}
            tool={String(pendingData.tool ?? "tool")}
            onDecide={(rid, decision) => controller.decide(sessionId, rid, decision)}
          />
        )
```

In the composer, disable it for observers by extending the `MessageInput` `disabled` prop:

```tsx
        <MessageInput
          disabled={status !== "running" || isObserver}
          readOnly={readOnly && status === "running"}
          onSend={(text) => controller.sendInput(sessionId, text)}
        />
```

- [ ] **Step 4: Typecheck + run the client suite**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client test`
Expected: PASS — existing component/store/e2e tests still green.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/SessionPanel.tsx
git commit -m "feat(desktop): show viewer roles, owner role controls, and disable observer write/approve UI"
```

---

## Task 6: Role enforcement end-to-end (two clients, one daemon)

**Files:**
- Test: `packages/client/src/roles.e2e.test.ts` (create)

The spec's acceptance test: Alice (owner) and Bob (default collaborator) against one in-process
daemon; demotion to observer blocks Bob's send and surfaces in presence; promotion restores it.

- [ ] **Step 1: Write the test**

Create `packages/client/src/roles.e2e.test.ts`:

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
function roleOf(store: ReturnType<typeof createSessionStore>, sessionId: string, userId: string) {
  return (store.getState().presence.get(sessionId) ?? []).find((v) => v.userId === userId)?.role;
}
function userMessages(store: ReturnType<typeof createSessionStore>, sessionId: string) {
  return (store.getState().transcripts.get(sessionId) ?? []).filter((e) => e.event.kind === "user_message");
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

describe("roles end-to-end", () => {
  it("owner can demote a collaborator to observer (blocking their send) and promote back", async () => {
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
    await waitFor(() => bob.store.getState().sessions.has(sessionId));

    alice.controller.openSession(sessionId);
    bob.controller.openSession(sessionId);

    // Alice is owner; Bob defaults to collaborator.
    await waitFor(() => roleOf(bob.store, sessionId, "u-a") === "owner" && roleOf(bob.store, sessionId, "u-b") === "collaborator");

    // Bob (collaborator) can send.
    bob.controller.sendInput(sessionId, "bob first");
    await waitFor(() => userMessages(bob.store, sessionId).some((e) => (e.event.data as { text?: string }).text === "bob first"));

    // Alice demotes Bob to observer; both clients see the new role.
    alice.controller.grantRole(sessionId, "u-b", "observer");
    await waitFor(() => roleOf(bob.store, sessionId, "u-b") === "observer");

    // Bob's send is now rejected: no new user_message; Bob receives an error.
    const before = userMessages(bob.store, sessionId).length;
    bob.controller.sendInput(sessionId, "bob blocked");
    await waitFor(() =>
      (bob.store.getState().transcripts.get(sessionId) ?? []).some(
        (e) => e.event.kind === "error" && /observer/i.test(String((e.event.data as { message?: string }).message ?? "")),
      ),
    );
    expect(userMessages(bob.store, sessionId).length).toBe(before);

    // Alice promotes Bob back; he can send again.
    alice.controller.grantRole(sessionId, "u-b", "collaborator");
    await waitFor(() => roleOf(bob.store, sessionId, "u-b") === "collaborator");
    bob.controller.sendInput(sessionId, "bob again");
    await waitFor(() => userMessages(bob.store, sessionId).some((e) => (e.event.data as { text?: string }).text === "bob again"));
  });
});
```

- [ ] **Step 2: Run the test**

Run: `pnpm --filter @cadre/client exec vitest run src/roles.e2e.test.ts`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/roles.e2e.test.ts
git commit -m "test(desktop): role enforcement end-to-end (demote blocks send, promote restores)"
```

---

## Task 7: Full verification sweep

**Files:** none (verification only)

- [ ] **Step 1: Run the entire test suite**

Run: `pnpm -r test`
Expected: PASS across all packages. (If any pre-existing presence test fails on the new `role`
field, update its expectation per Task 2 Step 5.)

- [ ] **Step 2: Typecheck the workspace**

Run: `pnpm -r typecheck`
Expected: no errors.

- [ ] **Step 3: Lint**

Run: `pnpm -r lint`
Expected: no errors. Fix any lint issues introduced, then re-run.

- [ ] **Step 4: Manual GUI smoke (UI verification)**

Open the same session in two browser windows. Confirm the owner (spawner) shows ★ and the other
shows as collaborator. As the owner, set the other to observer; confirm their composer disables
and a send attempt yields an "observer role is read-only" error in their transcript, while the
owner's window is unaffected. Promote back to collaborator; confirm sending works again.

Run (two terminals):
`pnpm dev:daemon`
`pnpm dev:gui:web`

If you cannot run the GUI in this environment, state that explicitly rather than claiming the UI works.

---

## Self-Review Notes

- **Spec coverage:** `Role` + `role.grant` + `PresenceViewer` (Task 1) · spawner/taker = owner (Task 2 spawn/takeover) · default collaborator via `effectiveRole` (Task 2) · observer rejected on input/decision/takeover, reply-to-requester-only (Task 2, e2e Task 6) · owner-only grant (Task 2) · role-stamped presence + re-emit on grant (Task 2) · cleanup on stop (Task 2) · client role display + owner controls + observer disabling (Tasks 3–5) · enforcement e2e (Task 6).
- **Out of scope (do not implement):** real auth/authZ (relay, Phase 6), per-machine roles, persistent grants, owner auto-transfer, resource×action grids, gating 3b `turn.acquire`/3c decisions by role (those phases aren't merged). **CLI role display** is deferred (the CLI has no presence UI); observer rejections already surface via the CLI's existing `error`-event rendering, so no CLI change is needed for v1.
- **Type consistency:** `Role` (`owner|collaborator|observer`) used identically in protocol, `SessionManager` (`roles` map, `effectiveRole`, `setRole`), the store, the controller signature, and `SessionPanel`. `PresenceViewer = Viewer + optional role`; the daemon always stamps `role`, clients read `v.role ?? "collaborator"`. `role.grant { sessionId, userId, role }` is identical in the schema, `roleGrant` handler, and `controller.grantRole`. The observer-rejection path uses `replyError` (per-connection) everywhere, distinct from `emitError` (broadcast). `spawn`/`decision`/`takeover` all gained a `ctx` parameter; `handle` is the sole caller of each.
```
