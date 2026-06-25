# W1 — Client Multi-Relay Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Per repo CLAUDE.md, coding tasks are dispatched to Codex (`gpt-5.5`) and given two-stage Claude review.

**Goal:** Generalize the desktop client from a single relay connection (`relayUser` + `org` scalars) to a pool of `RelayContext`s keyed by `contextId` (`relayUrl` | `"local"`), with persisted accounts + pinned workspaces, per-context connection lifecycle, and a one-time migration — while keeping existing components working via an active-context projection.

**Architecture:** A `RelayContext` owns everything per-relay (identity/device-key, org tree, transport, per-context session/machine/presence/turn/transcript slices, connection state). The store holds `contexts: Map<ContextId, RelayContext>` and `active: { contextId, workspaceId? }`. The existing top-level slices (`sessions`, `machines`, `presence`, `turns`, `transcripts`, `org`, `connection`) become a **projection of the active context** so current components need no changes this phase. Persisted: `relayAccounts[]` (saved logins) and `pinnedWorkspaces[]` (rail items). The legacy single `relayUser` migrates into `relayAccounts[0]`.

**Tech Stack:** TypeScript, zustand vanilla store, vitest. Files under `packages/client/src`.

---

## File structure

- Modify `packages/client/src/store/store.ts` — add context-pool state, projection logic, persisted accounts/pins, migration. Keep existing slice shapes as the active projection.
- Modify `packages/client/src/store/store.test.ts` — new suites for the pool, projection, persistence, migration.
- Create `packages/client/src/store/context.ts` — `RelayContext`, `ContextId`, `ActiveScope`, `PersistedRelayAccount` types + pure helpers (`emptyContext`, `projectActive`).
- Create `packages/client/src/store/context.test.ts` — unit tests for the pure helpers.
- Modify `packages/client/src/store/controller.ts` — connect/login operate on a context; relay connect path keyed by contextId; migration trigger.
- Modify `packages/client/src/components/AppShell.tsx` — one registry effect per relay context instead of one for `relayUser`.

Conventions: ASCII-only source (repo rule — see recent commits), `.js` import suffixes on relative imports, `saveSettings(currentSettings(get))` after any persisted mutation, Maps rebuilt immutably on update (match existing style).

---

## Task 1: Context types + pure helpers

**Files:**
- Create: `packages/client/src/store/context.ts`
- Test: `packages/client/src/store/context.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { emptyContext, projectActive, type RelayContext } from "./context.js";

describe("context helpers", () => {
  it("emptyContext seeds a local context with no identity/org", () => {
    const ctx = emptyContext("local", "local");
    expect(ctx.contextId).toBe("local");
    expect(ctx.kind).toBe("local");
    expect(ctx.identity).toBeUndefined();
    expect(ctx.org).toBeUndefined();
    expect(ctx.connection).toBe("disconnected");
    expect(ctx.sessions.size).toBe(0);
  });

  it("emptyContext seeds a relay context", () => {
    const ctx = emptyContext("relay", "wss://r");
    expect(ctx.kind).toBe("relay");
    expect(ctx.contextId).toBe("wss://r");
  });

  it("projectActive returns the active context slices, or empty defaults when missing", () => {
    const ctx = emptyContext("relay", "wss://r");
    ctx.connection = "connected";
    ctx.org = { workspaces: [] };
    ctx.sessions.set("s1", { sessionId: "s1" } as RelayContext["sessions"] extends Map<string, infer V> ? V : never);
    const contexts = new Map<string, RelayContext>([["wss://r", ctx]]);
    const proj = projectActive(contexts, { contextId: "wss://r" });
    expect(proj.connection).toBe("connected");
    expect(proj.org).toEqual({ workspaces: [] });
    expect(proj.sessions.size).toBe(1);

    const missing = projectActive(contexts, { contextId: "nope" });
    expect(missing.connection).toBe("disconnected");
    expect(missing.org).toBeUndefined();
    expect(missing.sessions.size).toBe(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- context.test`
Expected: FAIL — `./context.js` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
import type {
  MachineInfo, OrgTree, PresenceViewer, SessionEventMsg, SessionSummary, Viewer,
} from "@cadre/protocol";
import type { TransportInfo } from "@cadre/transport/client";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";
export type ContextId = string; // relayUrl, or the literal "local"

export interface ContextIdentity {
  userId: string;
  publicKey: string;
  secretKey: string;
  displayName: string;
  accessToken?: string;
  refreshToken?: string;
  relayOnly?: boolean;
}

export interface RelayContext {
  contextId: ContextId;
  kind: "relay" | "local";
  identity?: ContextIdentity;
  org?: OrgTree;
  connection: ConnectionState;
  connectionError?: string;
  transportMode?: TransportInfo;
  sessions: Map<string, SessionSummary>;
  machines: Map<string, MachineInfo>;
  presence: Map<string, PresenceViewer[]>;
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: Map<string, SessionEventMsg[]>;
}

export interface ActiveScope {
  contextId: ContextId;
  workspaceId?: string;
}

export interface PersistedRelayAccount {
  relayUrl: string;
  userId: string;
  publicKey: string;
  secretKey: string;
  displayName: string;
  refreshToken?: string;
  relayOnly?: boolean;
}

export interface PinnedWorkspace {
  relayUrl: string;
  workspaceId: string;
}

export function emptyContext(kind: "relay" | "local", contextId: ContextId): RelayContext {
  return {
    contextId,
    kind,
    connection: "disconnected",
    sessions: new Map(),
    machines: new Map(),
    presence: new Map(),
    turns: new Map(),
    transcripts: new Map(),
  };
}

export interface ActiveProjection {
  connection: ConnectionState;
  connectionError?: string;
  transportMode?: TransportInfo;
  org: OrgTree | undefined;
  sessions: Map<string, SessionSummary>;
  machines: Map<string, MachineInfo>;
  presence: Map<string, PresenceViewer[]>;
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: Map<string, SessionEventMsg[]>;
}

export function projectActive(contexts: Map<ContextId, RelayContext>, active: ActiveScope): ActiveProjection {
  const ctx = contexts.get(active.contextId);
  if (!ctx) {
    return {
      connection: "disconnected",
      org: undefined,
      sessions: new Map(),
      machines: new Map(),
      presence: new Map(),
      turns: new Map(),
      transcripts: new Map(),
    };
  }
  return {
    connection: ctx.connection,
    connectionError: ctx.connectionError,
    transportMode: ctx.transportMode,
    org: ctx.org,
    sessions: ctx.sessions,
    machines: ctx.machines,
    presence: ctx.presence,
    turns: ctx.turns,
    transcripts: ctx.transcripts,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- context.test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/context.ts packages/client/src/store/context.test.ts
git commit -m "feat(desktop): add RelayContext types and active-projection helpers"
```

---

## Task 2: Persisted accounts + pinned workspaces in settings

**Files:**
- Modify: `packages/client/src/store/store.ts` (PersistedSettings, loadSettings, currentSettings)
- Test: `packages/client/src/store/store.test.ts`

- [ ] **Step 1: Write the failing test** (append a suite)

```ts
describe("multi-relay persistence", () => {
  beforeEach(() => localStorage.clear());

  it("persists relayAccounts and pinnedWorkspaces across stores", () => {
    const store = createSessionStore();
    store.getState().addRelayAccount({
      relayUrl: "wss://r", userId: "u1", publicKey: "pk", secretKey: "sk", displayName: "Me",
    });
    store.getState().pinWorkspace({ relayUrl: "wss://r", workspaceId: "w1" });
    const reloaded = createSessionStore();
    expect(reloaded.getState().relayAccounts.map((a) => a.relayUrl)).toEqual(["wss://r"]);
    expect(reloaded.getState().pinnedWorkspaces).toEqual([{ relayUrl: "wss://r", workspaceId: "w1" }]);
  });

  it("migrates a legacy relayUser into relayAccounts[0] and pins nothing yet", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      daemonUrl: "ws://127.0.0.1:7878", userId: "g", name: "g",
      themeId: "quiet-editorial", themeMode: "system", fonts: {}, workspaces: [],
      keybindings: { navBack: "Alt+ArrowLeft", navForward: "Alt+ArrowRight" },
      relayUser: { relayUrl: "wss://old", userId: "u9", publicKey: "p", secretKey: "s", displayName: "Old" },
    }));
    const store = createSessionStore();
    expect(store.getState().relayAccounts).toEqual([
      { relayUrl: "wss://old", userId: "u9", publicKey: "p", secretKey: "s", displayName: "Old", relayOnly: undefined },
    ]);
    // legacy relayUser key dropped from persisted settings after migration
    expect(store.getState().relayUser).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @cadre/client test -- store.test`
Expected: FAIL — `addRelayAccount`/`pinWorkspace` not functions; `relayAccounts` undefined.

- [ ] **Step 3: Implement**

In `store.ts`:
1. Import the new types: `import type { ActiveScope, ContextId, PersistedRelayAccount, PinnedWorkspace, RelayContext } from "./context.js";` and `import { emptyContext, projectActive } from "./context.js";`
2. Extend `PersistedSettings` with `relayAccounts: PersistedRelayAccount[];` and `pinnedWorkspaces: PinnedWorkspace[];` and keep `relayUser?` only as a legacy input (not re-saved).
3. In `loadSettings`, after parsing, build `relayAccounts`: if `parsed.relayAccounts` is an array use it; else if a legacy `parsed.relayUser` exists, map it to `[{ relayUrl, userId, publicKey, secretKey, displayName, relayOnly }]`; else `[]`. Build `pinnedWorkspaces` from `parsed.pinnedWorkspaces` (array) else `[]`. Do **not** include `relayUser` in the returned settings.
4. `currentSettings` returns `relayAccounts` and `pinnedWorkspaces` (drop `relayUser`).
5. Add `SessionState` fields `relayAccounts: PersistedRelayAccount[]` and `pinnedWorkspaces: PinnedWorkspace[]`, and actions:

```ts
addRelayAccount(account: PersistedRelayAccount): void;
removeRelayAccount(relayUrl: string): void;
pinWorkspace(pin: PinnedWorkspace): void;
unpinWorkspace(pin: PinnedWorkspace): void;
```

Implementations (persist after each):

```ts
addRelayAccount: (account) => {
  set((s) => ({ relayAccounts: [...s.relayAccounts.filter((a) => a.relayUrl !== account.relayUrl), account] }));
  saveSettings(currentSettings(get));
},
removeRelayAccount: (relayUrl) => {
  set((s) => ({
    relayAccounts: s.relayAccounts.filter((a) => a.relayUrl !== relayUrl),
    pinnedWorkspaces: s.pinnedWorkspaces.filter((p) => p.relayUrl !== relayUrl),
  }));
  saveSettings(currentSettings(get));
},
pinWorkspace: (pin) => {
  set((s) => (s.pinnedWorkspaces.some((p) => p.relayUrl === pin.relayUrl && p.workspaceId === pin.workspaceId)
    ? {} : { pinnedWorkspaces: [...s.pinnedWorkspaces, pin] }));
  saveSettings(currentSettings(get));
},
unpinWorkspace: (pin) => {
  set((s) => ({ pinnedWorkspaces: s.pinnedWorkspaces.filter((p) => !(p.relayUrl === pin.relayUrl && p.workspaceId === pin.workspaceId)) }));
  saveSettings(currentSettings(get));
},
```

6. Initialize `relayAccounts: initial.relayAccounts`, `pinnedWorkspaces: initial.pinnedWorkspaces` in the store body. Keep `relayUser` field declared but always `undefined` after load (kept only so `setRelayUser` in Task 5 can be reframed; it is removed in Task 5).

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/client test -- store.test`
Expected: PASS (new suite). Existing suites still pass.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts
git commit -m "feat(desktop): persist relay accounts and pinned workspaces, migrate legacy relayUser"
```

---

## Task 3: Context pool state + active projection

**Files:**
- Modify: `packages/client/src/store/store.ts`
- Test: `packages/client/src/store/store.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
describe("context pool + active projection", () => {
  beforeEach(() => localStorage.clear());

  it("seeds a local context and makes it active by default", () => {
    const store = createSessionStore();
    expect(store.getState().contexts.has("local")).toBe(true);
    expect(store.getState().active.contextId).toBe("local");
  });

  it("upsertContext + setActiveScope projects that context's slices onto the top level", () => {
    const store = createSessionStore();
    store.getState().upsertContext({
      contextId: "wss://r", kind: "relay", connection: "connected",
      sessions: new Map([["s1", { sessionId: "s1", machineId: "m1" } as any]]),
      machines: new Map(), presence: new Map(), turns: new Map(), transcripts: new Map(),
      org: { workspaces: [] },
    });
    store.getState().setActiveScope({ contextId: "wss://r", workspaceId: "w1" });
    expect(store.getState().connection).toBe("connected");
    expect(store.getState().sessions.get("s1")?.machineId).toBe("m1");
    expect(store.getState().org).toEqual({ workspaces: [] });
    expect(store.getState().active.workspaceId).toBe("w1");
  });

  it("patchContext updates a context and re-projects only if it is active", () => {
    const store = createSessionStore();
    store.getState().upsertContext({ ...store.getState().contexts.get("local")!, contextId: "wss://r", kind: "relay" });
    store.getState().setActiveScope({ contextId: "local" });
    store.getState().patchContext("wss://r", (c) => { c.connection = "connected"; });
    // active is local, so top-level connection unchanged by the relay patch
    expect(store.getState().connection).toBe("disconnected");
    store.getState().setActiveScope({ contextId: "wss://r" });
    expect(store.getState().connection).toBe("connected");
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @cadre/client test -- store.test`
Expected: FAIL — `contexts`/`active`/`upsertContext`/`patchContext`/`setActiveScope` missing.

- [ ] **Step 3: Implement**

In `SessionState` add:

```ts
contexts: Map<ContextId, RelayContext>;
active: ActiveScope;
upsertContext(ctx: RelayContext): void;
patchContext(contextId: ContextId, mutate: (ctx: RelayContext) => void): void;
removeContext(contextId: ContextId): void;
setActiveScope(scope: ActiveScope): void;
```

Add a private projection helper used by the mutators:

```ts
function reproject(set: (p: Partial<SessionState>) => void, contexts: Map<ContextId, RelayContext>, active: ActiveScope) {
  set({ contexts, ...projectActive(contexts, active) });
}
```

Store-body init:

```ts
contexts: new Map([["local", emptyContext("local", "local")]]),
active: { contextId: "local" },
```

Actions:

```ts
upsertContext: (ctx) => {
  const contexts = new Map(get().contexts);
  contexts.set(ctx.contextId, ctx);
  reproject(set, contexts, get().active);
},
patchContext: (contextId, mutate) => {
  const contexts = new Map(get().contexts);
  const existing = contexts.get(contextId);
  if (!existing) return;
  const next = { ...existing, sessions: new Map(existing.sessions), machines: new Map(existing.machines), presence: new Map(existing.presence), turns: new Map(existing.turns), transcripts: new Map(existing.transcripts) };
  mutate(next);
  contexts.set(contextId, next);
  reproject(set, contexts, get().active);
},
removeContext: (contextId) => {
  const contexts = new Map(get().contexts);
  contexts.delete(contextId);
  let active = get().active;
  if (active.contextId === contextId) active = { contextId: "local" };
  reproject(set, contexts, active);
  set({ active });
},
setActiveScope: (scope) => {
  set({ active: scope, ...projectActive(get().contexts, scope) });
},
```

Note: keep the existing top-level slice fields (`sessions`, `machines`, `presence`, `turns`, `transcripts`, `org`, `connection`, `connectionError`, `transportMode`) — they are now the projection of `active`. Initialize them from `projectActive(initialContexts, { contextId: "local" })`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/client test -- store.test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts
git commit -m "feat(desktop): add RelayContext pool with active-context projection"
```

---

## Task 4: Route event/registry/org mutators through the active (or addressed) context

**Files:**
- Modify: `packages/client/src/store/store.ts`
- Test: `packages/client/src/store/store.test.ts`

Rationale: `applyEvent`, `applyRegistryEvent`, `setMachines`, `setOrgTree`, `removeMachineSessions`, and `setConnection` currently mutate the top-level slices. They must mutate the **active context** (the data source) and re-project. Also implement `applyOrgEvent` properly (currently a stub that wipes `org`).

- [ ] **Step 1: Write the failing test**

```ts
describe("mutators target the active context", () => {
  beforeEach(() => localStorage.clear());

  it("applyEvent(session.lifecycle) updates the active context and projection", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s1", summary: { sessionId: "s1", machineId: "m1" } as any } as any);
    expect(store.getState().sessions.get("s1")).toBeTruthy();
    expect(store.getState().contexts.get("local")!.sessions.get("s1")).toBeTruthy();
  });

  it("setOrgTree sets org on the active context", () => {
    const store = createSessionStore();
    store.getState().upsertContext({ ...store.getState().contexts.get("local")!, contextId: "wss://r", kind: "relay" });
    store.getState().setActiveScope({ contextId: "wss://r" });
    store.getState().setOrgTree({ workspaces: [{ workspaceId: "w1", name: "W", role: "owner", createdAt: "t", projects: [] }] });
    expect(store.getState().org?.workspaces[0].workspaceId).toBe("w1");
    expect(store.getState().contexts.get("wss://r")!.org?.workspaces[0].workspaceId).toBe("w1");
  });

  it("applyOrgEvent(workspace.removed) prunes the workspace from the active context org", () => {
    const store = createSessionStore();
    store.getState().setOrgTree({ workspaces: [
      { workspaceId: "w1", name: "A", role: "owner", createdAt: "t", projects: [] },
      { workspaceId: "w2", name: "B", role: "owner", createdAt: "t", projects: [] },
    ] });
    store.getState().applyOrgEvent({ type: "org", change: "workspace.removed", workspaceId: "w1" } as any);
    expect(store.getState().org?.workspaces.map((w) => w.workspaceId)).toEqual(["w2"]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @cadre/client test -- store.test`
Expected: FAIL (org event not applied; mutators not updating contexts).

- [ ] **Step 3: Implement**

Refactor the listed mutators to operate via `patchContext(get().active.contextId, (c) => { ... })`, moving the existing per-slice logic inside the mutate callback (operating on `c.sessions`, `c.machines`, etc.). Concretely:

- `setConnection(state, error)` → `patchContext(active, (c) => { c.connection = state; c.connectionError = error; })`.
- `setTransportMode(info)` → `patchContext(active, (c) => { c.transportMode = info; })`.
- `setMachines(list)` → `patchContext(active, (c) => { c.machines = new Map(list.map((m) => [m.machineId, m])); })`.
- `applyRegistryEvent` → same switch, but mutate `c.machines` inside `patchContext`.
- `removeMachineSessions` → mutate `c.sessions/transcripts/presence/turns` inside `patchContext`.
- `applyEvent` → the whole switch runs inside `patchContext(active, (c) => { ... })`, mutating `c.*` instead of `prev.*`. Keep `insertBySeq` usage.
- `setOrgTree(org)` → `patchContext(active, (c) => { c.org = org; })`.
- `applyOrgEvent(event)` → implement real handling on `c.org`:

```ts
applyOrgEvent: (event) => patchContext(get().active.contextId, (c) => {
  if (!c.org) return;
  const ws = [...c.org.workspaces];
  switch (event.change) {
    case "workspace.removed":
      c.org = { workspaces: ws.filter((w) => w.workspaceId !== event.workspaceId) };
      return;
    case "workspace.created":
    case "project.created":
    case "project.removed":
    case "checkout.created":
    case "checkout.removed":
    case "member.changed":
      // Structural changes: simplest correct behavior is to mark the tree stale so the
      // controller refetches GET /org for this context. Set a per-context dirty flag.
      c.orgStale = true;
      return;
    default:
      return;
  }
}),
```

Add `orgStale?: boolean` to `RelayContext` (in `context.ts`) and have the controller (Task 6) refetch + `setOrgTree` when it observes `orgStale`. (Keeps event-application simple and correct without re-deriving the full tree from deltas.)

Provide a helper so non-active addressed updates are possible later (W2/W5), but this phase routes everything through `active`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/client test -- store.test`
Expected: PASS (new + existing suites).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts packages/client/src/store/context.ts
git commit -m "feat(desktop): route store mutators through the active context, implement org events"
```

---

## Task 5: Replace `relayUser`/legacy-workspace API with context-derived accessors

**Files:**
- Modify: `packages/client/src/store/store.ts`
- Modify: `packages/client/src/store/controller.ts` (call sites)
- Modify: `packages/client/src/store/store.test.ts` (drop/adjust legacy-workspace + setRelayUser suites)
- Grep + fix any other `relayUser`/`createWorkspace`(legacy)/`workspaces`(legacy) consumers under `packages/client/src`.

- [ ] **Step 1: Identify consumers**

Run: `grep -rn "relayUser\|\.workspaces\b\|activeWorkspaceId\|setRelayUser\|createWorkspace\|assignProject\|renameWorkspace\|deleteWorkspace" packages/client/src`
Expected: a list including `controller.ts`, `WorkspaceSidebar.tsx`, `AppShell.tsx`, `MachineOverview.tsx`, tests.

- [ ] **Step 2: Write/adjust failing tests**

Remove the legacy `describe("workspaces slice", ...)` and the `setRelayUser` persistence test from `store.test.ts`. Add:

```ts
it("relayAccount drives a relay context's identity (no scalar relayUser)", () => {
  const store = createSessionStore();
  const account = { relayUrl: "wss://r", userId: "u1", publicKey: "pk", secretKey: "sk", displayName: "Me" };
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  const ctx = store.getState().contexts.get("wss://r");
  expect(ctx?.kind).toBe("relay");
  expect(ctx?.identity?.userId).toBe("u1");
});
```

- [ ] **Step 3: Implement**

1. Remove from `SessionState`: `relayUser`, `setRelayUser`, legacy `workspaces`, `activeWorkspaceId`, `createWorkspace`(legacy local), `renameWorkspace`, `deleteWorkspace`, `assignProject`, `setLegacyWorkspaces`, `setActiveWorkspace`. (Keep `legacyMigratedAt` only if controller still reads it; otherwise remove — see Task 6, which moves migration to relay-side and no longer needs the local list.)
2. Add `ensureContextForAccount(account: PersistedRelayAccount): void` — builds (if absent) a relay `RelayContext` with `identity` from the account and inserts via `upsertContext`.
3. The `Workspace`/`ProjectRef` legacy types and `migrateWorkspaces` are deleted (the c09f715 relay-side migration already moved real data; the legacy local list is dead once `relayUser` is gone). Keep `loadSettings` tolerant of old keys (ignore them).
4. Update `controller.ts` call sites to use `relayAccounts` + contexts (full rework in Task 6; here just make it compile — replace `getState().relayUser` reads with `getState().relayAccounts[...]`/active context identity).
5. For component consumers (`WorkspaceSidebar.tsx`, `MachineOverview.tsx`, `AppShell.tsx`): this phase keeps them compiling by reading the **active context** projection (`s.org`, `s.machines`) and the new accessors. The legacy `createWorkspace`/dropdown UI in `WorkspaceSidebar.tsx` is replaced wholesale in W2 — for W1, gate the legacy dropdown branch behind a temporary `s.org` check and remove references to deleted actions (render nothing where a deleted action was wired, leaving a `// W2: rail replaces this` comment). Do not invest in UI here.

- [ ] **Step 4: Typecheck + tests**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client test`
Expected: PASS (no references to removed symbols).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src
git commit -m "refactor(desktop): drop scalar relayUser and legacy local-workspace API in favor of contexts"
```

---

## Task 6: Controller — per-context connect lifecycle + relay-side org refetch

**Files:**
- Modify: `packages/client/src/store/controller.ts`
- Modify: `packages/client/src/components/AppShell.tsx`
- Test: `packages/client/src/store/controller.test.ts`

- [ ] **Step 1: Read the current controller**

Read `packages/client/src/store/controller.ts` fully (relay connect at ~106-150, org APIs ~53-56). Note the existing `createRelayRegistry` usage in `AppShell.tsx`.

- [ ] **Step 2: Write the failing test**

```ts
import { describe, it, expect, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

describe("controller multi-context", () => {
  it("connectContext authenticates an account, builds its context, fetches org", async () => {
    const store = createSessionStore();
    const fetchOrgTree = vi.fn().mockResolvedValue({ workspaces: [{ workspaceId: "w1", name: "W", role: "owner", createdAt: "t", projects: [] }] });
    const controller = createController(store, { fetchOrgTree, /* inject other deps as the real signature requires */ } as any);
    store.getState().addRelayAccount({ relayUrl: "wss://r", userId: "u1", publicKey: "pk", secretKey: "sk", displayName: "Me" });
    await controller.connectContext("wss://r");
    expect(fetchOrgTree).toHaveBeenCalled();
    expect(store.getState().contexts.get("wss://r")?.org?.workspaces[0].workspaceId).toBe("w1");
  });
});
```

Adjust the dependency-injection shape to match the real `createController` signature found in Step 1 (the test must compile against it). If the controller currently reads globals directly, refactor it to accept injectable `fetchOrgTree`/registry factory so it is testable (this is a legitimate part of the task).

- [ ] **Step 3: Implement**

1. Add `connectContext(contextId: ContextId): Promise<void>` — looks up the matching `relayAccount`, calls `ensureContextForAccount`, authenticates (refresh→access), starts the per-context transport/registry, then `fetchOrgTree()` → `setOrgTree` on that context (use `patchContext` if not active). Set the context's `connection` via the store.
2. Add `disconnectContext(contextId)` — stop that context's transport/registry; `removeContext` if it was a one-off, else mark disconnected.
3. Add `refreshOrgIfStale(contextId)` — if the context's `orgStale`, refetch `GET /org` and `setOrgTree`, clear the flag. Wire it to fire after `applyOrgEvent` sets the flag (e.g., the registry/event subscriber calls it).
4. Org write APIs (`createWorkspace` via REST, `createOrgProject`, `createCheckout`, `deleteCheckout`) gain a `contextId` parameter (default = active relay context) so they target the right relay; otherwise unchanged.
5. Remove the legacy relay-side migration block that depended on the local `workspaces` list (data already migrated by c09f715). Keep `legacyMigratedAt` handling only if other code needs it; otherwise delete.
6. `AppShell.tsx`: replace the single `relayUser` registry effect with an effect that, for each `relayAccount`, calls `controller.connectContext(account.relayUrl)` on mount and `disconnectContext` on cleanup. The local context connects via the existing daemon-connect path keyed to `"local"`.

- [ ] **Step 4: Typecheck + tests**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src
git commit -m "feat(desktop): per-context connect lifecycle and relay-scoped org APIs"
```

---

## Task 7: Smoke-render + screenshot the unchanged sidebar against a relay context

**Files:**
- Modify: `packages/client/src/scenarios/registry.tsx` (add/adjust a scenario seeding a relay context + active workspace)
- Verify via the GUI dev framework.

- [ ] **Step 1: Seed a scenario**

Add a scenario that builds the store, `addRelayAccount` + `upsertContext` for one relay with a small org tree (1 workspace, 1 project, 1 checkout), and `setActiveScope` to that workspace. Reuse existing scenario helpers.

- [ ] **Step 2: Screenshot**

Run: `pnpm --filter @cadre/client screenshots`
Then Read the relevant PNG in `packages/client/screenshots/` and confirm the sidebar renders the workspace/project from the active context (no rail yet — that is W2).

- [ ] **Step 3: e2e**

Run: `pnpm --filter @cadre/client test:e2e`
Expected: PASS (existing flows unaffected; the active-context projection preserves behavior).

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/scenarios/registry.tsx
git commit -m "test(desktop): scenario seeding a relay context for the active-projection sidebar"
```

---

## Self-review notes

- **Spec coverage (W1):** RelayContext (T1), persisted accounts/pins + migration (T2), context pool + projection (T3), event routing + org events (T4), removal of scalar relayUser/legacy local-workspace API (T5), per-context lifecycle + relay-scoped org refetch (T6), render verification (T7). All §3 items covered.
- **Deferred to W2 (intentional):** the rail UI, add/join/pin flow UI, `OrgWorkspaceContents` node refactor. W1 keeps the existing sidebar working via projection.
- **Type consistency:** `ContextId`, `RelayContext`, `ActiveScope`, `PersistedRelayAccount`, `PinnedWorkspace` defined in `context.ts` (T1) and used verbatim in T2–T6. `orgStale` added to `RelayContext` in T4 and consumed in T6.
- **Open detail for execution:** T6's exact DI shape must match the real `createController` signature (read in T6 Step 1); the test is written to compile against it.
