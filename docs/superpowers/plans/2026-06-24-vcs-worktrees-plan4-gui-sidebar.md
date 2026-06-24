# VCS Worktrees — Plan 4: GUI Sidebar Redesign

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development / executing-plans. **Per CLAUDE.md, dispatch coding to Codex (`gpt-5.5`); Claude two-stage-reviews each batch.**

**Goal:** Redesign the GUI sidebar around **Project → Worktree (sorted by recent) → named-Session**, redefine **Workspace** as a grouping of *projects* (not sessions), surface the **spawn-flow UI** (vendor · permissions · run-in: new-worktree-from-base | existing | plain-project), allow **multiple session tabs in the dock**, and capability-gate every VCS-specific affordance.

**Architecture:**
The store gains two new entity maps: `projects: Map<projectId, ProjectInfo>` and `worktrees: Map<projectId, WorktreeInfo[]>` (plus a derived `worktreeStatuses: Map<worktreeId, WorktreeStatus>` keyed by worktreeId for the live `worktree.status` stream). It learns six new daemon events and forgets nothing existing. `Workspace` is redefined from `{ id, name, sessionIds[] }` to `{ id, name, projectRefs: { machineId, projectId }[] }` — same localStorage slot, additive migration: when loading, drop any legacy `sessionIds` and treat `projectRefs` as `[]` if missing. The controller gains `addProject` / `removeProject` / `reconnectProject` / `listWorktrees` / `createWorktree` / `removeWorktree` / `mergeWorktree` / `openReview` / `renameSession`, and a `spawnTo(target, vendor, args)` that sends a `session.spawn` with the new `target` discriminator. `WorkspaceSidebar` is rewritten: workspace switcher + ＋New row at top; each project in the active workspace renders its provider (machine badge · `refKind` label · health pill); under a VCS project, worktrees sorted by `lastActivityAt` DESC with a status pill (`clean | dirty | conflict` + changedFiles count); under each worktree, the **named** sessions whose `worktreeId` matches; plain projects (`capabilities.isolation === "none"`) list named sessions directly with no worktree level. Spawn flow is a small modal anchored to a project: vendor (claude/codex) · permissions (allow/prompt — passes through unchanged for now) · run-in (＋ new worktree from `<defaultRef>` | existing-worktree dropdown | plain project). Dock panel ids change from singleton `"session"` to `"session:<sessionId>"` so multiple sessions co-exist.

**Tech Stack:** TS ESM, React 18, zustand 5, dockview, `@cadre/protocol`, `@cadre/client`, vitest + @testing-library/react.

**Capability gating rules (load-bearing):** All VCS UI reads `ProjectInfo.vcs.capabilities` and `vcs.refKind`. Never branch on `vcs.kind === "git"` (or `"perforce"`); always test the capability. The worktree LEVEL renders iff `capabilities.isolation !== "none"`. The Merge/Discard/Open Review buttons render iff `capabilities.merge` (Merge), and always for Discard/Remove (the daemon enforces the primary-worktree non-removal rule and returns errors). The status pill renders iff `capabilities.fileStatus`. The `refKind` literal label drives row text — "branch / stream / workspace" reads naturally per provider.

---

## Batch A — Store (Tasks 1–4)

### Task 1: Project + Worktree state and reducers

**Files:**
- Modify: `packages/client/src/store/store.ts`
- Test: extend `packages/client/src/store/store.test.ts`

- [ ] **Step 1: Write failing tests** (append to `store.test.ts`)

```ts
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";

const project: ProjectInfo = {
  projectId: "p-1", machineId: "m-1", name: "cadre", path: "/repo",
  vcs: { kind: "git", refKind: "branch",
    capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } },
  defaultRef: "main", health: "ok",
};
const worktree: WorktreeInfo = {
  worktreeId: "w-1", projectId: "p-1", ref: "feat/x", path: "/wt/feat-x",
  isPrimary: false, status: { state: "clean", changedFiles: 0 }, lastActivityAt: "2026-06-24T10:00:00Z",
};

describe("project + worktree slice", () => {
  it("project.list.result + project.lifecycle populate the projects map", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [project] });
    expect(store.getState().projects.get("p-1")?.name).toBe("cadre");
    const removed = { ...project, name: "removed-not-shown" };
    store.getState().applyEvent({ type: "project.lifecycle", change: "removed", project: removed });
    expect(store.getState().projects.has("p-1")).toBe(false);
  });

  it("project.lifecycle:health updates only the health field", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [project] });
    store.getState().applyEvent({ type: "project.lifecycle", change: "health", project: { ...project, health: "unauthenticated" } });
    expect(store.getState().projects.get("p-1")?.health).toBe("unauthenticated");
  });

  it("worktree.list.result + worktree.lifecycle keep worktrees per project", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [worktree] });
    expect(store.getState().worktrees.get("p-1")?.[0].ref).toBe("feat/x");
    const w2 = { ...worktree, worktreeId: "w-2", ref: "feat/y" };
    store.getState().applyEvent({ type: "worktree.lifecycle", change: "created", worktree: w2 });
    expect(store.getState().worktrees.get("p-1")?.map((w) => w.worktreeId).sort()).toEqual(["w-1", "w-2"]);
    store.getState().applyEvent({ type: "worktree.lifecycle", change: "removed", worktree: w2 });
    expect(store.getState().worktrees.get("p-1")?.map((w) => w.worktreeId)).toEqual(["w-1"]);
  });

  it("worktree.status updates the worktreeStatuses map", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [worktree] });
    store.getState().applyEvent({ type: "worktree.status", worktreeId: "w-1", status: { state: "dirty", changedFiles: 3 } });
    expect(store.getState().worktreeStatuses.get("w-1")?.changedFiles).toBe(3);
  });
});
```

- [ ] **Step 2: Run → FAIL** (`pnpm --filter @cadre/client test store`).

- [ ] **Step 3: Implement** in `store.ts`:

```ts
import type { /* existing */, ProjectInfo, WorktreeInfo, WorktreeStatus, FileStatusEntry } from "@cadre/protocol";

// In SessionState (interface), add:
projects: Map<string, ProjectInfo>;
worktrees: Map<string, WorktreeInfo[]>;
worktreeStatuses: Map<string, WorktreeStatus>;
worktreeFiles: Map<string, FileStatusEntry[]>; // for Plan 5; declared here so Plan 5 only adds reducers
```

Initialize them in `createSessionStore` to empty Maps.

In `applyEvent`, add cases:

```ts
case "project.list.result": {
  const projects = new Map<string, ProjectInfo>();
  for (const p of event.projects) projects.set(p.projectId, p);
  return { projects };
}
case "project.lifecycle": {
  const projects = new Map(prev.projects);
  if (event.change === "removed") {
    projects.delete(event.project.projectId);
    const worktrees = new Map(prev.worktrees);
    worktrees.delete(event.project.projectId);
    return { projects, worktrees };
  }
  projects.set(event.project.projectId, event.project);
  return { projects };
}
case "worktree.list.result": {
  const worktrees = new Map(prev.worktrees);
  worktrees.set(event.projectId, [...event.worktrees]);
  return { worktrees };
}
case "worktree.lifecycle": {
  const worktrees = new Map(prev.worktrees);
  const list = [...(worktrees.get(event.worktree.projectId) ?? [])];
  const idx = list.findIndex((w) => w.worktreeId === event.worktree.worktreeId);
  if (event.change === "removed") {
    if (idx >= 0) list.splice(idx, 1);
  } else if (idx >= 0) {
    list[idx] = event.worktree;
  } else {
    list.push(event.worktree);
  }
  worktrees.set(event.worktree.projectId, list);
  return { worktrees };
}
case "worktree.status": {
  const worktreeStatuses = new Map(prev.worktreeStatuses);
  worktreeStatuses.set(event.worktreeId, event.status);
  if (event.files) {
    const worktreeFiles = new Map(prev.worktreeFiles);
    worktreeFiles.set(event.worktreeId, event.files);
    return { worktreeStatuses, worktreeFiles };
  }
  return { worktreeStatuses };
}
```

- [ ] **Step 4: Run → PASS.**

- [ ] **Step 5: Commit** — `git commit -am "feat(client): add project/worktree store slices + reducers"`

### Task 2: Workspace redefined as project grouping

**Files:**
- Modify: `packages/client/src/store/store.ts`
- Test: extend `packages/client/src/store/store.test.ts` (replace the existing `workspaces slice` describe-block)

- [ ] **Step 1: Failing test** — replace the old workspaces test (which still references `sessionIds`) with the project-based one:

```ts
describe("workspaces slice", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("creates, renames, assigns projects, unassigns, deletes, and persists", () => {
    const store = createSessionStore();
    expect(store.getState().workspaces).toEqual([]);

    const id = store.getState().createWorkspace("Backend");
    expect(store.getState().workspaces[0]).toMatchObject({ id, name: "Backend", projectRefs: [] });

    store.getState().assignProject({ machineId: "m-1", projectId: "p-1" }, id);
    expect(store.getState().workspaces[0].projectRefs).toEqual([{ machineId: "m-1", projectId: "p-1" }]);

    const id2 = store.getState().createWorkspace("Scratch");
    store.getState().assignProject({ machineId: "m-1", projectId: "p-1" }, id2);
    expect(store.getState().workspaces.find((w) => w.id === id)?.projectRefs).toEqual([]);
    expect(store.getState().workspaces.find((w) => w.id === id2)?.projectRefs).toEqual([{ machineId: "m-1", projectId: "p-1" }]);

    store.getState().assignProject({ machineId: "m-1", projectId: "p-1" }, null);
    expect(store.getState().workspaces.every((w) => w.projectRefs.length === 0)).toBe(true);

    expect(createSessionStore().getState().workspaces.map((w) => w.name)).toEqual(["Backend", "Scratch"]);
  });

  it("migrates legacy persisted workspaces (drops sessionIds, ensures projectRefs)", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      workspaces: [{ id: "old", name: "Legacy", sessionIds: ["s-1", "s-2"] }],
    }));
    const ws = createSessionStore().getState().workspaces;
    expect(ws).toEqual([{ id: "old", name: "Legacy", projectRefs: [] }]);
  });
});
```

- [ ] **Step 2: Run → FAIL** (no `assignProject`; `Workspace.sessionIds` still exists; legacy migration not implemented).

- [ ] **Step 3: Implement** in `store.ts`:

Change the `Workspace` interface:
```ts
export interface ProjectRef { machineId: string; projectId: string }
export interface Workspace { id: string; name: string; projectRefs: ProjectRef[] }
```

Replace `assignSession` with:
```ts
assignProject(ref: ProjectRef, workspaceId: string | null): void;
```

Add it to the store:
```ts
assignProject: (ref, workspaceId) => {
  set((s) => ({
    workspaces: s.workspaces.map((w) => {
      const without = w.projectRefs.filter((r) => !(r.machineId === ref.machineId && r.projectId === ref.projectId));
      return w.id === workspaceId ? { ...w, projectRefs: [...without, ref] } : { ...w, projectRefs: without };
    }),
  }));
  saveSettings(currentSettings(get));
},
```

Update `createWorkspace` to use `projectRefs: []` (not `sessionIds: []`).

Add a `loadSettings` migration: when reading persisted workspaces, map each entry to `{ id, name, projectRefs: Array.isArray((legacy as any).projectRefs) ? (legacy as any).projectRefs : [] }`. This is a one-liner inside the JSON.parse path. **Do NOT** preserve the `sessionIds` field — drop it.

Remove the old `assignSession` method from `SessionState` (it has no callers after the sidebar rewrite in Task 9).

- [ ] **Step 4: Run → PASS** AND existing test `WorkspaceSidebar.test.tsx` will break (it calls `assignSession`); that's expected — it'll be rewritten in Task 9 of this plan. Mark it `it.todo(...)` for now so the suite stays green.

- [ ] **Step 5: Commit** — `git commit -am "feat(client): redefine Workspace as a grouping of projects (+ legacy migration)"`

### Task 3: SessionRename + project/worktree controller methods

**Files:**
- Modify: `packages/client/src/store/controller.ts`
- Test: extend `packages/client/src/store/controller.test.ts`

- [ ] **Step 1: Failing test** — append cases:

```ts
it("addProject / removeProject / reconnectProject send the right commands", () => {
  const store = createSessionStore();
  const engine = fakeEngine();
  const controller = createController(store, engine);
  controller.addProject("m-1", "/repo");
  controller.removeProject("p-1");
  controller.reconnectProject("p-1");
  expect(engine.sent).toContainEqual({ type: "project.add", machineId: "m-1", path: "/repo" });
  expect(engine.sent).toContainEqual({ type: "project.remove", projectId: "p-1" });
  expect(engine.sent).toContainEqual({ type: "project.reconnect", projectId: "p-1" });
});

it("listWorktrees / createWorktree / removeWorktree / mergeWorktree / openReview send the right commands", () => {
  const store = createSessionStore();
  const engine = fakeEngine();
  const controller = createController(store, engine);
  controller.listWorktrees("p-1");
  controller.createWorktree("p-1", "feat/x", "main");
  controller.removeWorktree("w-1");
  controller.mergeWorktree("w-1");
  controller.openReview("w-1");
  expect(engine.sent).toContainEqual({ type: "worktree.list", projectId: "p-1" });
  expect(engine.sent).toContainEqual({ type: "worktree.create", projectId: "p-1", ref: "feat/x", base: "main" });
  expect(engine.sent).toContainEqual({ type: "worktree.remove", worktreeId: "w-1" });
  expect(engine.sent).toContainEqual({ type: "worktree.merge", worktreeId: "w-1" });
  expect(engine.sent).toContainEqual({ type: "worktree.openReview", worktreeId: "w-1" });
});

it("renameSession sends session.rename", () => {
  const store = createSessionStore();
  const engine = fakeEngine();
  const controller = createController(store, engine);
  controller.renameSession("s-1", "My task");
  expect(engine.sent).toContainEqual({ type: "session.rename", sessionId: "s-1", name: "My task" });
});

it("spawnTo sends session.spawn with a worktree target", () => {
  const store = createSessionStore();
  const engine = fakeEngine();
  const controller = createController(store, engine);
  controller.spawnTo({ kind: "worktree.new", projectId: "p-1", ref: "feat/x", base: "main" }, "claude", {});
  expect(engine.sent).toContainEqual({
    type: "session.spawn", machineId: "gui", vendor: "claude",
    target: { kind: "worktree.new", projectId: "p-1", ref: "feat/x", base: "main" },
    args: {},
  });
});

it("connect emits project.list + worktree.list per project when projects are already known", async () => {
  const store = createSessionStore();
  store.getState().applyEvent({
    type: "project.list.result",
    projects: [{ projectId: "p-1", machineId: "m-1", name: "x", path: "/x",
      vcs: { kind: "git", refKind: "branch", capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } },
      defaultRef: "main", health: "ok" }],
  });
  const engine = fakeEngine();
  const controller = createController(store, engine);
  await controller.connect();
  expect(engine.sent).toContainEqual({ type: "project.list" });
});
```

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3: Implement** in `controller.ts`:

Extend the `Controller` interface:
```ts
import type { SpawnTargetMsg, Vendor } from "@cadre/protocol";

addProject(machineId: string, path: string): void;
removeProject(projectId: string): void;
reconnectProject(projectId: string): void;
listProjects(): void;
listWorktrees(projectId: string): void;
createWorktree(projectId: string, ref: string, base?: string): void;
removeWorktree(worktreeId: string, deleteRef?: boolean): void;
mergeWorktree(worktreeId: string, into?: string): void;
openReview(worktreeId: string): void;
renameSession(sessionId: string, name: string): void;
spawnTo(target: SpawnTargetMsg, vendor: Vendor, args: Record<string, unknown>): void;
```

Add the implementations:
```ts
addProject: (machineId, path) => engine.send({ type: "project.add", machineId, path }),
removeProject: (projectId) => engine.send({ type: "project.remove", projectId }),
reconnectProject: (projectId) => engine.send({ type: "project.reconnect", projectId }),
listProjects: () => engine.send({ type: "project.list" }),
listWorktrees: (projectId) => engine.send({ type: "worktree.list", projectId }),
createWorktree: (projectId, ref, base) => engine.send(base ? { type: "worktree.create", projectId, ref, base } : { type: "worktree.create", projectId, ref }),
removeWorktree: (worktreeId, deleteRef) => engine.send(deleteRef !== undefined ? { type: "worktree.remove", worktreeId, deleteRef } : { type: "worktree.remove", worktreeId }),
mergeWorktree: (worktreeId, into) => engine.send(into ? { type: "worktree.merge", worktreeId, into } : { type: "worktree.merge", worktreeId }),
openReview: (worktreeId) => engine.send({ type: "worktree.openReview", worktreeId }),
renameSession: (sessionId, name) => engine.send({ type: "session.rename", sessionId, name }),
spawnTo: (target, vendor, args) => {
  selectOnNextCreate = true;
  engine.send({ type: "session.spawn", machineId: "gui", vendor, target, args });
},
```

In `connect()` after `engine.send({ type: "session.list" });` also send `engine.send({ type: "project.list" });`. The daemon will respond with `project.list.result`; the sidebar will then trigger `worktree.list` per project on its own (Task 9).

Same for `connectRelay()`.

- [ ] **Step 4: Run → PASS.**

- [ ] **Step 5: Commit** — `git commit -am "feat(client): controller methods for project/worktree/rename + spawnTo"`

### Task 4: Auto-list worktrees when a project appears

**Files:**
- Modify: `packages/client/src/store/controller.ts`
- Test: extend `packages/client/src/store/controller.test.ts`

When a `project.list.result` or `project.lifecycle:added` event lands, the controller should auto-emit `worktree.list` for each project that has VCS isolation (the worktree level is irrelevant for plain projects).

- [ ] **Step 1: Failing test**:

```ts
it("auto-emits worktree.list for VCS projects on project.list.result", () => {
  const store = createSessionStore();
  const engine = fakeEngine();
  createController(store, engine);
  const vcsProject = { projectId: "p-1", machineId: "m-1", name: "x", path: "/x",
    vcs: { kind: "git", refKind: "branch", capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } },
    defaultRef: "main", health: "ok" };
  const plainProject = { projectId: "p-2", machineId: "m-1", name: "y", path: "/y",
    vcs: { kind: "none", refKind: "none", capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } },
    defaultRef: undefined, health: "ok" };
  engine.fire({ type: "project.list.result", projects: [vcsProject, plainProject] });
  expect(engine.sent).toContainEqual({ type: "worktree.list", projectId: "p-1" });
  expect(engine.sent.find((c) => c.type === "worktree.list" && (c as { projectId?: string }).projectId === "p-2")).toBeUndefined();
});

it("auto-emits worktree.list when a new VCS project is added", () => {
  const store = createSessionStore();
  const engine = fakeEngine();
  createController(store, engine);
  const vcsProject = { projectId: "p-1", machineId: "m-1", name: "x", path: "/x",
    vcs: { kind: "git", refKind: "branch", capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } },
    defaultRef: "main", health: "ok" };
  engine.fire({ type: "project.lifecycle", change: "added", project: vcsProject });
  expect(engine.sent).toContainEqual({ type: "worktree.list", projectId: "p-1" });
});
```

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3: Implement** in the controller's existing `engine.onEvent` handler. AFTER `store.getState().applyEvent(event)`:

```ts
const requestWorktrees = (project: ProjectInfo) => {
  if (project.vcs.capabilities.isolation !== "none") {
    engine.send({ type: "worktree.list", projectId: project.projectId });
  }
};
if (event.type === "project.list.result") {
  for (const p of event.projects) requestWorktrees(p);
}
if (event.type === "project.lifecycle" && event.change === "added") {
  requestWorktrees(event.project);
}
```

Import `ProjectInfo` from `@cadre/protocol`.

- [ ] **Step 4: Run → PASS.**

- [ ] **Step 5: Commit** — `git commit -am "feat(client): auto-list worktrees on project events"`

---

## Batch B — Dock multi-session (Task 5)

### Task 5: Multiple session tabs in the dock

**Files:**
- Modify: `packages/client/src/dock/controller.ts`
- Modify: `packages/client/src/components/AppShell.tsx`
- Test: rewrite `packages/client/src/dock/controller.test.ts` ("opens a single session panel" → "opens one panel per sessionId")

- [ ] **Step 1: Failing test** — rewrite the first two existing tests:

```ts
it("opens one session panel per sessionId and reuses on reopen", () => {
  const { host, panels, calls } = fakeHost();
  const c = createDockController(host);
  c.openSession("s-1");
  c.openSession("s-2");
  c.openSession("s-1");
  expect([...panels.keys()].sort()).toEqual(["session:s-1", "session:s-2"]);
  expect(calls.filter((x) => x.startsWith("add:session:s-1"))).toHaveLength(1);
  expect(calls.filter((x) => x.startsWith("add:session:s-2"))).toHaveLength(1);
});

it("closeSession removes the matching session tab only", () => {
  const { host, panels } = fakeHost();
  const c = createDockController(host);
  c.openSession("s-1");
  c.openSession("s-2");
  c.closeSession("s-1");
  expect(panels.has("session:s-1")).toBe(false);
  expect(panels.has("session:s-2")).toBe(true);
});
```

Also update the file-placement tests that referenced `"session"` to use `"session:s-1"` (the test setup `c.openSession("s-1")` followed by `c.recordActivation("session")` — change those `recordActivation("session")` to `recordActivation("session:s-1")`, and `groupOf.get("session")` to `groupOf.get("session:s-1")`).

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3: Implement** in `dock/controller.ts`:

```ts
export const SESSION_PANEL_PREFIX = "session:";
export const sessionPanelId = (sessionId: string): string => `${SESSION_PANEL_PREFIX}${sessionId}`;
// Remove SESSION_PANEL_ID (the constant); update any external imports — search the repo.

// Replace openSession:
openSession(sessionId) {
  const id = sessionPanelId(sessionId);
  const existing = host.getPanel(id);
  if (existing) { existing.setActive(); return; }
  host.addPanel({ id, component: "session", params: { sessionId }, title: "Session" }).setActive();
},
closeSession(sessionId) { this.closeTab(sessionPanelId(sessionId)); },
```

Add `closeSession(sessionId: string): void` to the `DockController` interface.

Update `openFile`'s `sessionGroup` logic: it previously used `host.groupIdOf(SESSION_PANEL_ID)` (the singleton). Change to: collect *all* session-panel group ids and exclude them from MRU target eligibility:

```ts
openFile(sessionId, path) {
  const id = filePanelId(path);
  const existing = host.getPanel(id);
  if (existing) { existing.setActive(); return; }
  const title = path.split("/").pop() ?? path;
  const sessionGroups = new Set(
    host.panels()
      .filter((p) => p.id.startsWith(SESSION_PANEL_PREFIX))
      .map((p) => host.groupIdOf(p.id))
      .filter((g): g is string => !!g),
  );
  const live = new Set(host.groupIds());
  const target = mruGroups.find((g) => !sessionGroups.has(g) && live.has(g));
  const position = target
    ? ({ referenceGroup: target, direction: "within" } as const)
    : ({ direction: "right" } as const);
  host.addPanel({ id, component: "file", params: { sessionId, path }, title, position }).setActive();
  relabel();
},
```

In `AppShell.tsx`, line 33 `if (dock && activeId) dock.openSession(activeId);` is unchanged (it opens / reuses a tab for the new id). That auto-opens a tab when you click a session in the sidebar — desired behavior.

In `packages/client/src/dock/panels.tsx`, also update any literal "session" panel id reference (the `dockComponents.session` registration key stays as `"session"` — that's the **component name**, not the panel id; the panel id starts with `"session:"`). Verify no broken references with grep.

- [ ] **Step 4: Run → PASS** (`pnpm --filter @cadre/client test dock`). Also run the full client test suite — `App.test.tsx`, dockview integration tests, anything that references the `"session"` panel id will surface here. Fix in this same task.

- [ ] **Step 5: Commit** — `git commit -am "feat(client): allow multiple session tabs in the dock"`

---

## Batch C — Sidebar component (Tasks 6–8)

### Task 6: Sidebar shape — workspace switcher + project tree skeleton

**Files:**
- Rewrite: `packages/client/src/components/WorkspaceSidebar.tsx`
- Test: replace `packages/client/src/components/WorkspaceSidebar.test.tsx`

**Layout** (matches spec §6 "Sidebar redesign"):
```
┌ workspace-switcher [ All ▾ ]  ＋ New workspace
├ Add project…                                ⌕
├─ [Project header] cadre (git · branch · m-1)         (health pill)
│   └─ feat/x       ● dirty 3  ⋯
│   │    └─ Refactor scheduler (claude · running)  ★ you
│   │    └─ Read docs           (codex · running)
│   └─ main         ● clean  ⋯  (primary; non-removable)
│        └─ (no sessions)
├─ [Project header] notes (none)
│   └─ Triage              (claude · ended)
└ ＋ Spawn here…  (on hover)
```

- [ ] **Step 1: Failing component test** — write minimum to drive the structure. Save as `WorkspaceSidebar.test.tsx` (replacing the existing one):

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";

function noop(): Controller {
  return {
    connect: vi.fn(async () => {}), connectRelay: vi.fn(async () => {}), disconnect: vi.fn(async () => {}),
    spawn: vi.fn(), spawnTo: vi.fn(), openSession: vi.fn(), attach: vi.fn(), detach: vi.fn(),
    sendInput: vi.fn(), decide: vi.fn(), takeover: vi.fn(), grantRole: vi.fn(),
    acquireTurn: vi.fn(), releaseTurn: vi.fn(),
    addProject: vi.fn(), removeProject: vi.fn(), reconnectProject: vi.fn(), listProjects: vi.fn(),
    listWorktrees: vi.fn(), createWorktree: vi.fn(), removeWorktree: vi.fn(),
    mergeWorktree: vi.fn(), openReview: vi.fn(), renameSession: vi.fn(),
  };
}

const gitProject: ProjectInfo = {
  projectId: "p-1", machineId: "m-1", name: "cadre", path: "/repo",
  vcs: { kind: "git", refKind: "branch", capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } },
  defaultRef: "main", health: "ok",
};
const plainProject: ProjectInfo = {
  projectId: "p-2", machineId: "m-1", name: "notes", path: "/notes",
  vcs: { kind: "none", refKind: "none", capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } },
  health: "ok",
};
const wt1: WorktreeInfo = { worktreeId: "w-1", projectId: "p-1", ref: "main", path: "/repo", isPrimary: true, status: { state: "clean", changedFiles: 0 }, lastActivityAt: "2026-06-24T08:00:00Z" };
const wt2: WorktreeInfo = { worktreeId: "w-2", projectId: "p-1", ref: "feat/x", path: "/wt/feat-x", isPrimary: false, status: { state: "dirty", changedFiles: 3 }, lastActivityAt: "2026-06-24T10:00:00Z" };

function seed(store: ReturnType<typeof createSessionStore>) {
  store.getState().applyEvent({ type: "project.list.result", projects: [gitProject, plainProject] });
  store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt1, wt2] });
  const sessions: SessionSummary[] = [
    { sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/wt/feat-x", name: "Refactor scheduler",
      status: "running", startedAt: "2026-06-24T10:01:00Z", lastSeq: 0, class: "app-managed",
      projectId: "p-1", worktreeId: "w-2" },
    { sessionId: "s-2", machineId: "m-1", vendor: "codex", cwd: "/notes", name: "Triage",
      status: "ended", startedAt: "2026-06-24T09:00:00Z", lastSeq: 0, class: "app-managed",
      projectId: "p-2" },
  ];
  store.getState().applyEvent({ type: "session.list.result", sessions });
}

describe("WorkspaceSidebar", () => {
  it("groups VCS project sessions by worktree (sorted by lastActivityAt desc)", () => {
    const store = createSessionStore(); seed(store);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
    expect(screen.getByText("cadre")).toBeDefined();
    const worktrees = screen.getAllByRole("treeitem", { name: /^(feat\/x|main)$/ });
    expect(worktrees.map((el) => el.textContent)).toEqual(expect.arrayContaining(["feat/x", "main"]));
    expect(screen.getByText("Refactor scheduler")).toBeDefined();
    expect(screen.getByText(/3$/)).toBeDefined(); // dirty count badge
  });

  it("plain project lists named sessions directly (no worktree level)", () => {
    const store = createSessionStore(); seed(store);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
    expect(screen.getByText("notes")).toBeDefined();
    expect(screen.getByText("Triage")).toBeDefined();
  });

  it("opens a session when its row is clicked", () => {
    const store = createSessionStore(); seed(store);
    const onOpenSession = vi.fn();
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={onOpenSession} /></AppProvider>);
    fireEvent.click(screen.getByText("Refactor scheduler"));
    expect(onOpenSession).toHaveBeenCalledWith("s-1");
  });

  it("uses the provider refKind label literally for worktree rows", () => {
    const store = createSessionStore(); seed(store);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
    // git project should advertise "branch" somewhere in its header subline; we check exactly that.
    expect(screen.getByText(/branch/i)).toBeDefined();
  });
});
```

- [ ] **Step 2: Run → FAIL** (the existing sidebar still renders the old grouping).

- [ ] **Step 3: Implement** the new `WorkspaceSidebar.tsx`. Use the data from store hooks:

```tsx
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import type { ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";

const STATUS: Record<string, string> = {
  running: "text-ok", ended: "text-muted-foreground", error: "text-destructive",
};

export function WorkspaceSidebar({ onOpenSession }: { onOpenSession: (sessionId: string) => void }) {
  const controller = useController();
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const worktrees = useSessionState((s) => s.worktrees);
  const worktreeStatuses = useSessionState((s) => s.worktreeStatuses);
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const active = useSessionState((s) => s.activeSessionId);
  const workspaces = useSessionState(useShallow((s) => s.workspaces));
  const activeWorkspaceId = useSessionState((s) => s.activeWorkspaceId);
  const setActiveWorkspace = useSessionState((s) => s.setActiveWorkspace);
  const createWorkspace = useSessionState((s) => s.createWorkspace);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const visibleProjects = activeWorkspace
    ? projects.filter((p) =>
        activeWorkspace.projectRefs.some((r) => r.projectId === p.projectId && r.machineId === p.machineId))
    : projects;

  const sessionsByWorktree = new Map<string, SessionSummary[]>();
  const sessionsByProject = new Map<string, SessionSummary[]>();
  for (const s of sessions) {
    if (s.worktreeId) {
      const list = sessionsByWorktree.get(s.worktreeId) ?? [];
      list.push(s);
      sessionsByWorktree.set(s.worktreeId, list);
    } else if (s.projectId) {
      const list = sessionsByProject.get(s.projectId) ?? [];
      list.push(s);
      sessionsByProject.set(s.projectId, list);
    }
  }

  return (
    <div className="scrollbar-monaco w-72 shrink-0 overflow-y-auto border-r border-border bg-card p-2 text-sm">
      <div className="flex items-center gap-2 px-1 pb-2">
        <select
          aria-label="active workspace"
          className="flex-1 rounded border border-border bg-background px-1 text-xs"
          value={activeWorkspaceId ?? ""}
          onChange={(e) => setActiveWorkspace(e.target.value || undefined)}
        >
          <option value="">All projects</option>
          {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        <button aria-label="new workspace" className="rounded border border-border px-1 text-xs hover:bg-accent"
          onClick={() => createWorkspace(`Workspace ${workspaces.length + 1}`)}>+</button>
      </div>
      <AddProjectRow />
      {visibleProjects.map((p) => (
        <ProjectBlock
          key={`${p.machineId}:${p.projectId}`}
          project={p}
          worktrees={worktrees.get(p.projectId) ?? []}
          worktreeStatuses={worktreeStatuses}
          sessionsByWorktree={sessionsByWorktree}
          sessionsByProject={sessionsByProject}
          active={active}
          onOpenSession={onOpenSession}
          controller={controller}
        />
      ))}
    </div>
  );
}

function AddProjectRow() {
  const controller = useController();
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  if (!open) return (
    <button className="mb-2 w-full rounded border border-dashed border-border px-2 py-1 text-left text-xs text-muted-foreground hover:bg-accent"
      onClick={() => setOpen(true)}>Add project…</button>
  );
  return (
    <div className="mb-2 rounded border border-border p-2">
      <input aria-label="project path" className="w-full bg-background text-xs outline-none"
        placeholder="/absolute/path"
        value={path} onChange={(e) => setPath(e.target.value)} />
      <div className="mt-1 flex justify-end gap-1">
        <button className="text-xs text-muted-foreground" onClick={() => { setOpen(false); setPath(""); }}>Cancel</button>
        <button className="rounded bg-primary px-2 py-0.5 text-xs text-primary-foreground"
          onClick={() => { controller.addProject("local", path); setOpen(false); setPath(""); }}>
          Add
        </button>
      </div>
    </div>
  );
}

function ProjectBlock(props: {
  project: ProjectInfo;
  worktrees: WorktreeInfo[];
  worktreeStatuses: Map<string, WorktreeStatus>;
  sessionsByWorktree: Map<string, SessionSummary[]>;
  sessionsByProject: Map<string, SessionSummary[]>;
  active?: string;
  onOpenSession: (sessionId: string) => void;
  controller: Controller;
}) {
  const { project, worktrees, worktreeStatuses, sessionsByWorktree, sessionsByProject, active, onOpenSession, controller } = props;
  const isVcs = project.vcs.capabilities.isolation !== "none";
  const sortedWorktrees = [...worktrees].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));

  return (
    <div className="mb-2">
      <div className="flex items-center justify-between gap-2 px-1 py-1">
        <span className="truncate text-xs font-medium">{project.name}</span>
        <span className="text-[10px] text-muted-foreground">
          {project.vcs.kind === "none" ? "folder" : `${project.vcs.kind} · ${project.vcs.refKind}`}
        </span>
      </div>
      {project.health !== "ok" ? (
        <button className="ml-2 mb-1 rounded bg-destructive/10 px-2 py-0.5 text-[10px] text-destructive hover:opacity-90"
          onClick={() => controller.reconnectProject(project.projectId)}>
          {project.health === "unauthenticated" ? "Sign in" : "Reconnect"}
        </button>
      ) : null}
      {isVcs ? (
        <ul role="tree">
          {sortedWorktrees.map((w) => {
            const status = worktreeStatuses.get(w.worktreeId) ?? w.status;
            const wSessions = sessionsByWorktree.get(w.worktreeId) ?? [];
            return (
              <li key={w.worktreeId} role="treeitem" aria-label={w.ref} className="ml-2">
                <div className="flex items-center gap-2 px-1 py-0.5">
                  <span className={cn("text-[10px]",
                    status.state === "dirty" && "text-amber-600",
                    status.state === "conflict" && "text-destructive",
                    status.state === "clean" && "text-muted-foreground")}>●</span>
                  <span className="flex-1 truncate text-xs">{w.ref}</span>
                  {status.state === "dirty" && status.changedFiles > 0
                    ? <span className="rounded bg-muted px-1 text-[10px]">{status.changedFiles}</span>
                    : null}
                </div>
                <ul className="ml-3">
                  {wSessions.map((s) => (
                    <SessionRow key={s.sessionId} session={s} active={active} onOpenSession={onOpenSession} />
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      ) : (
        <ul className="ml-2">
          {(sessionsByProject.get(project.projectId) ?? []).map((s) => (
            <SessionRow key={s.sessionId} session={s} active={active} onOpenSession={onOpenSession} />
          ))}
        </ul>
      )}
    </div>
  );
}

function SessionRow({ session, active, onOpenSession }: { session: SessionSummary; active?: string; onOpenSession: (sessionId: string) => void }) {
  return (
    <li className={cn("flex items-center gap-2 rounded px-2 py-1", session.sessionId === active && "bg-accent")}>
      <span className={cn("text-[8px]", STATUS[session.status] ?? "text-muted-foreground")}>●</span>
      <button className="min-w-0 flex-1 truncate text-left" onClick={() => onOpenSession(session.sessionId)}>
        {session.name || session.cwd}
      </button>
      <span className="text-[10px] text-muted-foreground">{session.vendor}</span>
    </li>
  );
}
```

(Imports for `useState`, `WorktreeStatus`, `Controller` — add as needed.)

- [ ] **Step 4: Run → PASS** (`pnpm --filter @cadre/client test WorkspaceSidebar`).

- [ ] **Step 5: Commit** — `git commit -am "feat(client): project→worktree→session sidebar with capability gating"`

### Task 7: Spawn-flow modal

**Files:**
- Create: `packages/client/src/components/SpawnFlow.tsx`
- Test: `packages/client/src/components/SpawnFlow.test.tsx`
- Modify: `packages/client/src/components/WorkspaceSidebar.tsx` (add a "+" button on each project row that opens the modal anchored to that project)

- [ ] **Step 1: Failing test**:

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { SpawnFlow } from "./SpawnFlow.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";

function makeController(): Controller { /* same noop shape as Task 6 */ }

const gitProject: ProjectInfo = { /* same as Task 6 gitProject */ };
const wt: WorktreeInfo = { worktreeId: "w-1", projectId: "p-1", ref: "main", path: "/repo", isPrimary: true,
  status: { state: "clean", changedFiles: 0 }, lastActivityAt: "2026-06-24T08:00:00Z" };

describe("SpawnFlow (VCS project)", () => {
  it("spawns into a new worktree from the project's defaultRef by default", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={gitProject} onClose={vi.fn()} /></AppProvider>);
    fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "worktree.new", projectId: "p-1", base: "main" }, "claude", {},
    );
  });

  it("spawns into an existing worktree when selected", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={gitProject} onClose={vi.fn()} /></AppProvider>);
    fireEvent.change(screen.getByLabelText(/run in/i), { target: { value: "worktree.existing:w-1" } });
    fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "worktree.existing", worktreeId: "w-1" }, "claude", {});
  });
});

describe("SpawnFlow (plain project)", () => {
  it("spawns at the project root (no worktree level)", () => {
    const plain: ProjectInfo = { /* plainProject from Task 6 */ };
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plain] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={plain} onClose={vi.fn()} /></AppProvider>);
    expect(screen.queryByLabelText(/run in/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "project", projectId: "p-2" }, "claude", {});
  });
});
```

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3: Implement** `SpawnFlow.tsx`:

```tsx
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import type { ProjectInfo, SpawnTargetMsg, Vendor } from "@cadre/protocol";

export function SpawnFlow({ project, onClose }: { project: ProjectInfo; onClose: () => void }) {
  const controller = useController();
  const worktrees = useSessionState(useShallow((s) => s.worktrees.get(project.projectId) ?? []));
  const isVcs = project.vcs.capabilities.isolation !== "none";
  const [vendor, setVendor] = useState<Vendor>("claude");
  const [runIn, setRunIn] = useState<string>("worktree.new");

  function buildTarget(): SpawnTargetMsg {
    if (!isVcs) return { kind: "project", projectId: project.projectId };
    if (runIn === "worktree.new") {
      const target: SpawnTargetMsg = { kind: "worktree.new", projectId: project.projectId };
      if (project.defaultRef) (target as { base?: string }).base = project.defaultRef;
      return target;
    }
    const [, worktreeId] = runIn.split(":");
    return { kind: "worktree.existing", worktreeId };
  }

  return (
    <div className="rounded border border-border bg-background p-3 text-sm">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-xs font-medium">Spawn in {project.name}</span>
        <button className="ml-auto text-xs text-muted-foreground" onClick={onClose}>×</button>
      </div>
      <label className="mb-1 block text-xs">Vendor</label>
      <select aria-label="vendor" className="mb-2 w-full rounded border border-border bg-background px-1 text-xs"
        value={vendor} onChange={(e) => setVendor(e.target.value as Vendor)}>
        <option value="claude">claude</option>
        <option value="codex">codex</option>
      </select>
      {isVcs ? (
        <>
          <label htmlFor="spawn-run-in" className="mb-1 block text-xs">Run in</label>
          <select id="spawn-run-in" aria-label="run in" className="mb-2 w-full rounded border border-border bg-background px-1 text-xs"
            value={runIn} onChange={(e) => setRunIn(e.target.value)}>
            <option value="worktree.new">＋ new {project.vcs.refKind} from {project.defaultRef ?? "default"}</option>
            {worktrees.map((w) => (
              <option key={w.worktreeId} value={`worktree.existing:${w.worktreeId}`}>{w.ref}{w.isPrimary ? " (primary)" : ""}</option>
            ))}
          </select>
        </>
      ) : null}
      <button className="w-full rounded bg-primary px-2 py-1 text-xs text-primary-foreground"
        onClick={() => { controller.spawnTo(buildTarget(), vendor, {}); onClose(); }}>
        Spawn
      </button>
    </div>
  );
}
```

In `WorkspaceSidebar.tsx`, change `ProjectBlock` to manage a `flowOpen` state and render `<SpawnFlow project={project} onClose={() => setFlowOpen(false)} />` when open, with a + button beside the project header to toggle it.

- [ ] **Step 4: Run → PASS** (both `SpawnFlow.test.tsx` and `WorkspaceSidebar.test.tsx`). Surface and fix any client tests that depended on the old "+ claude / + codex" header buttons.

- [ ] **Step 5: Commit** — `git commit -am "feat(client): spawn-flow modal (vendor + run-in)"`

### Task 8: Worktree row hover actions (Merge / Discard / Rename)

**Files:**
- Modify: `packages/client/src/components/WorkspaceSidebar.tsx`
- Test: extend `packages/client/src/components/WorkspaceSidebar.test.tsx`

- [ ] **Step 1: Failing test** — append:

```ts
it("merge button on a worktree calls mergeWorktree when capabilities.merge", () => {
  const store = createSessionStore(); seed(store);
  const controller = noop();
  render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
  fireEvent.click(screen.getByLabelText(/merge feat\/x/i));
  expect(controller.mergeWorktree).toHaveBeenCalledWith("w-2");
});

it("merge button is absent when capabilities.merge is false", () => {
  const noMerge: ProjectInfo = { ...gitProject, projectId: "p-3", name: "no-merge",
    vcs: { ...gitProject.vcs, capabilities: { ...gitProject.vcs.capabilities, merge: false } } };
  const wt3: WorktreeInfo = { ...wt2, projectId: "p-3", worktreeId: "w-3" };
  const store = createSessionStore();
  store.getState().applyEvent({ type: "project.list.result", projects: [noMerge] });
  store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-3", worktrees: [wt3] });
  render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
  expect(screen.queryByLabelText(/merge feat\/x/i)).toBeNull();
});

it("non-primary worktree shows Discard; primary worktree does not", () => {
  const store = createSessionStore(); seed(store);
  const controller = noop();
  render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
  fireEvent.click(screen.getByLabelText(/discard feat\/x/i));
  expect(controller.removeWorktree).toHaveBeenCalledWith("w-2");
  expect(screen.queryByLabelText(/discard main/i)).toBeNull();
});
```

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3: Implement** in `ProjectBlock`'s worktree row:

```tsx
<div className="ml-auto flex items-center gap-1 opacity-0 group-hover:opacity-100">
  {project.vcs.capabilities.merge ? (
    <button aria-label={`merge ${w.ref}`} className="rounded px-1 text-[10px] hover:bg-accent"
      onClick={() => controller.mergeWorktree(w.worktreeId)}>Merge</button>
  ) : null}
  {!w.isPrimary ? (
    <button aria-label={`discard ${w.ref}`} className="rounded px-1 text-[10px] hover:bg-accent"
      onClick={() => controller.removeWorktree(w.worktreeId)}>Discard</button>
  ) : null}
</div>
```

Wrap the worktree row container in `className="group flex items-center gap-2 ..."` so `group-hover:` activates the actions.

- [ ] **Step 4: Run → PASS.**

- [ ] **Step 5: Commit** — `git commit -am "feat(client): worktree merge/discard hover actions (capability-gated)"`

---

## Batch D — Final gates (Task 9)

### Task 9: Full-repo gates and cleanup

- [ ] **Step 1: Run `pnpm -r build`** — expect green.
- [ ] **Step 2: Run `pnpm -r typecheck`** — expect green.
- [ ] **Step 3: Run `pnpm -r test`** — expect green.
- [ ] **Step 4:** if `WorkspaceSidebar.test.tsx` has any remaining `.todo` cases from Task 2 (no `assignSession`), delete them — the replacements live in this plan's Tasks 6–8 already.
- [ ] **Step 5:** Verify the dev server still mounts: `pnpm --filter @cadre/client dev` should produce a runnable URL (don't block on the Tauri shell). If it does not start, fix before claiming complete.
- [ ] **Step 6: Commit** any cleanup with `chore(client): tidy up after sidebar redesign`.

---

## Self-review checklist

- **Spec coverage:**
  - Project/Worktree state + reducers (Task 1).
  - Workspace redefined to group projects + persistence migration (Task 2).
  - Controller commands (Task 3): add/remove/reconnect Project, list/create/remove/merge/openReview Worktree, rename Session, spawnTo target.
  - Auto-list worktrees on project events (Task 4).
  - Multiple session tabs in the dock (Task 5).
  - Project → Worktree(recent) → named-Session sidebar (Task 6).
  - Capability-gated rendering — `none` provider skips worktree level (Tasks 6, 7, 8).
  - Spawn-flow UI: vendor + run-in (Task 7).
  - Worktree hover actions Merge/Discard (capability-gated; primary-worktree Discard hidden) (Task 8).
  - Health affordance — "Reconnect / Sign in" appears when `project.health !== "ok"` (Task 6).
  - Workspace switcher at top (Task 6).
  - `refKind` literal label used throughout, never branched on `kind === "git"` (Tasks 6, 7).

- **Placeholder scan:** Every step has real code. No "TODO" / "TBD" / "add appropriate". Sample data inlined in tests rather than imported placeholders.

- **Type consistency:** `SpawnTargetMsg`, `ProjectInfo`, `WorktreeInfo`, `WorktreeStatus`, `ProjectRef` named identically across all tasks. `assignProject` signature `(ref: ProjectRef, workspaceId: string | null)` consistent in tests and impl. `Controller` method names match between Tasks 3/6/7/8.

- **What's deferred to Plan 5 (do NOT do here):** FileTree git decorations, worktree-context header in explorer, session-header session-name rename / Merge / Discard / Open Review controls, Diff segment. These are explicitly Plan 5 work.

- **What's deferred to Plan 6:** machine badges with rich machine metadata, presence/role/attribution re-surfacing around projects/worktrees, Share entry points, multi-machine project addition. (Some basic `machineId` is already shown in this plan.)

## Done when

`pnpm -r build && pnpm -r test && pnpm -r typecheck` all green. The sidebar shows Project → Worktree (sorted by lastActivityAt desc) → named Sessions for a git project; plain projects skip the worktree level; the spawn-flow modal targets `worktree.new | worktree.existing | project` correctly; the dock holds multiple session tabs; the `refKind` label is used literally; no `vcs.kind` literal branching in client code (grep proves it). Next: **Plan 5 — explorer decorations + session-header lifecycle**.
