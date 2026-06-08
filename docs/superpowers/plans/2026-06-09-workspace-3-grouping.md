# Workspace Plan 3 — workspaces grouping

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add GUI-local **workspaces** — named, persisted groupings of sessions — and a sidebar that lists sessions grouped by workspace (with an implicit "Ungrouped" group), letting the user create/rename/delete workspaces and assign sessions to them.

**Architecture:** A `workspaces` slice on the existing Zustand store (persisted like the theme/font slices). A `WorkspaceSidebar` component renders groups over the daemon's live session list and routes session selection to the dock controller. No protocol/daemon change.

**Tech Stack:** existing. **Depends on Plan 2** (uses the dock controller + `AppShell` structure).

**Spec:** `docs/superpowers/specs/2026-06-09-workspace-design.md` (Plan 3 scope).

**Conventions:** Commit to `main`; Conventional Commits scope `desktop`; no AI co-author trailer; relative `.js` imports; pnpm via `--filter @cadre/client`.

---

## File Structure

- Modify `packages/client/src/store/store.ts` — add `workspaces`/`activeWorkspaceId` + setters + persistence.
- Modify `packages/client/src/store/store.test.ts` — append a `workspaces slice` describe.
- Create `packages/client/src/components/WorkspaceSidebar.tsx` — grouped sessions + workspace management.
- Create `packages/client/src/components/WorkspaceSidebar.test.tsx`.
- Modify `packages/client/src/components/AppShell.tsx` — use `WorkspaceSidebar` in place of `SessionSidebar`.

---

### Task 1: workspaces store slice + persistence

**Files:** Modify `packages/client/src/store/store.ts`, `packages/client/src/store/store.test.ts`

- [ ] **Step 1: Append the failing test** to `store.test.ts` (inside a new describe, with its own localStorage cleanup):

```ts
describe("workspaces slice", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("creates, renames, assigns, unassigns, deletes, and persists", () => {
    const store = createSessionStore();
    expect(store.getState().workspaces).toEqual([]);

    const id = store.getState().createWorkspace("Backend");
    expect(store.getState().workspaces).toHaveLength(1);
    expect(store.getState().workspaces[0]).toMatchObject({ id, name: "Backend", sessionIds: [] });

    store.getState().renameWorkspace(id, "API");
    expect(store.getState().workspaces[0].name).toBe("API");

    store.getState().assignSession("s-1", id);
    expect(store.getState().workspaces[0].sessionIds).toEqual(["s-1"]);
    // assigning to a different workspace moves it (no duplicates across workspaces)
    const id2 = store.getState().createWorkspace("Scratch");
    store.getState().assignSession("s-1", id2);
    expect(store.getState().workspaces.find((w) => w.id === id)?.sessionIds).toEqual([]);
    expect(store.getState().workspaces.find((w) => w.id === id2)?.sessionIds).toEqual(["s-1"]);
    // unassign (null) removes from all
    store.getState().assignSession("s-1", null);
    expect(store.getState().workspaces.every((w) => !w.sessionIds.includes("s-1"))).toBe(true);

    // persistence
    expect(createSessionStore().getState().workspaces.map((w) => w.name)).toEqual(["API", "Scratch"]);

    store.getState().deleteWorkspace(id);
    expect(store.getState().workspaces.map((w) => w.name)).toEqual(["Scratch"]);
  });
});
```

- [ ] **Step 2: Run to verify fail**

Run: `pnpm --filter @cadre/client test -- store`
Expected: FAIL (`createWorkspace` not a function).

- [ ] **Step 3: Edit `store.ts`** — add the types, state, setters, and persistence.

Add near the top:
```ts
export interface Workspace { id: string; name: string; sessionIds: string[] }
```

Extend `SessionState` (after the theme members):
```ts
  workspaces: Workspace[];
  activeWorkspaceId?: string;

  createWorkspace(name: string): string;
  renameWorkspace(id: string, name: string): void;
  deleteWorkspace(id: string): void;
  assignSession(sessionId: string, workspaceId: string | null): void;
  setActiveWorkspace(id: string | undefined): void;
```

Extend `PersistedSettings` with `workspaces: Workspace[]`, give `loadSettings` fallback `workspaces: []`, include `workspaces` in `currentSettings`. Add to initial state `workspaces: initial.workspaces, activeWorkspaceId: undefined,`.

Add the setters in `createSessionStore` (persist the ones that change membership/identity):
```ts
    createWorkspace: (name) => {
      const id = `ws-${Math.random().toString(36).slice(2, 9)}`;
      set((s) => ({ workspaces: [...s.workspaces, { id, name, sessionIds: [] }] }));
      saveSettings(currentSettings(get));
      return id;
    },
    renameWorkspace: (id, name) => {
      set((s) => ({ workspaces: s.workspaces.map((w) => (w.id === id ? { ...w, name } : w)) }));
      saveSettings(currentSettings(get));
    },
    deleteWorkspace: (id) => {
      set((s) => ({ workspaces: s.workspaces.filter((w) => w.id !== id) }));
      saveSettings(currentSettings(get));
    },
    assignSession: (sessionId, workspaceId) => {
      set((s) => ({
        workspaces: s.workspaces.map((w) => {
          const without = w.sessionIds.filter((x) => x !== sessionId);
          return w.id === workspaceId ? { ...w, sessionIds: [...without, sessionId] } : { ...w, sessionIds: without };
        }),
      }));
      saveSettings(currentSettings(get));
    },
    setActiveWorkspace: (id) => set({ activeWorkspaceId: id }),
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/client test -- store`
Expected: PASS (existing + new workspaces test).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts
git commit -m "feat(desktop): add gui-local workspaces store slice"
```

---

### Task 2: WorkspaceSidebar

**Files:** Create `packages/client/src/components/WorkspaceSidebar.tsx`, `packages/client/src/components/WorkspaceSidebar.test.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { SessionSummary } from "@cadre/protocol";

function noop(): Controller {
  return { connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), spawn: vi.fn(), openSession: vi.fn(), sendInput: vi.fn(), decide: vi.fn() };
}
function seed(store: ReturnType<typeof createSessionStore>) {
  const s: SessionSummary = { sessionId: "s-1", machineId: "gui", vendor: "claude", cwd: "/proj", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed" };
  store.getState().applyEvent({ type: "session.list.result", sessions: [s] });
}

describe("WorkspaceSidebar", () => {
  it("shows Ungrouped sessions, creates a workspace, assigns, and opens on click", () => {
    const store = createSessionStore(); seed(store);
    const controller = noop();
    const onOpenSession = vi.fn();
    render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={onOpenSession} /></AppProvider>);

    // session appears under Ungrouped
    expect(screen.getByText("Ungrouped")).toBeDefined();
    expect(screen.getByText(/~\/proj/)).toBeDefined();

    // create a workspace
    fireEvent.click(screen.getByLabelText("new workspace"));
    expect(store.getState().workspaces).toHaveLength(1);

    // assign the session to it via the row's workspace select
    const wsId = store.getState().workspaces[0].id;
    fireEvent.change(screen.getByLabelText("assign s-1"), { target: { value: wsId } });
    expect(store.getState().workspaces[0].sessionIds).toEqual(["s-1"]);

    // clicking the session opens it
    fireEvent.click(screen.getByText(/~\/proj/));
    expect(onOpenSession).toHaveBeenCalledWith("s-1");
  });
});
```

- [ ] **Step 2: Run to verify fail**

Run: `pnpm --filter @cadre/client test -- WorkspaceSidebar`
Expected: FAIL ("Cannot find module './WorkspaceSidebar.js'").

- [ ] **Step 3: Implement `WorkspaceSidebar.tsx`**

```tsx
import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import type { SessionSummary } from "@cadre/protocol";

const STATUS: Record<string, string> = { running: "text-ok", ended: "text-muted-foreground", error: "text-destructive" };
const UNGROUPED = "__ungrouped__";

export function WorkspaceSidebar({ onOpenSession }: { onOpenSession: (sessionId: string) => void }) {
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const workspaces = useSessionState(useShallow((s) => s.workspaces));
  const active = useSessionState((s) => s.activeSessionId);
  const createWorkspace = useSessionState((s) => s.createWorkspace);
  const renameWorkspace = useSessionState((s) => s.renameWorkspace);
  const deleteWorkspace = useSessionState((s) => s.deleteWorkspace);
  const assignSession = useSessionState((s) => s.assignSession);

  const groupOf = new Map<string, string>();
  for (const w of workspaces) for (const id of w.sessionIds) groupOf.set(id, w.id);

  const groups: { id: string; name: string; sessions: SessionSummary[] }[] = [
    ...workspaces.map((w) => ({ id: w.id, name: w.name, sessions: sessions.filter((s) => groupOf.get(s.sessionId) === w.id) })),
    { id: UNGROUPED, name: "Ungrouped", sessions: sessions.filter((s) => !groupOf.has(s.sessionId)) },
  ];

  return (
    <div className="w-60 shrink-0 overflow-y-auto border-r border-border bg-card p-2 text-sm">
      <div className="flex items-center justify-between px-1 pb-2">
        <span className="text-[10px] uppercase tracking-wider text-muted-foreground">Workspaces</span>
        <button aria-label="new workspace" className="rounded border border-border px-1 text-xs hover:bg-accent" onClick={() => createWorkspace(`Workspace ${workspaces.length + 1}`)}>+</button>
      </div>
      {groups.map((g) => (
        <div key={g.id} className="mb-2">
          <div className="flex items-center gap-1 px-1">
            {g.id === UNGROUPED ? (
              <span className="text-xs font-medium text-muted-foreground">{g.name}</span>
            ) : (
              <>
                <input
                  aria-label={`rename ${g.id}`}
                  className="w-full bg-transparent text-xs font-medium outline-none focus:underline"
                  defaultValue={g.name}
                  onBlur={(e) => renameWorkspace(g.id, e.target.value.trim() || g.name)}
                />
                <button aria-label={`delete ${g.id}`} className="text-muted-foreground hover:text-destructive" onClick={() => deleteWorkspace(g.id)}>×</button>
              </>
            )}
          </div>
          <ul className="mt-1">
            {g.sessions.map((s) => (
              <li key={s.sessionId} className={cn("flex items-center gap-2 rounded px-2 py-1", s.sessionId === active && "bg-accent")}>
                <span className={cn("text-[8px]", STATUS[s.status] ?? "text-muted-foreground")}>●</span>
                <button className="min-w-0 flex-1 truncate text-left" onClick={() => onOpenSession(s.sessionId)}>
                  {s.vendor} · ~{s.cwd}
                </button>
                <select
                  aria-label={`assign ${s.sessionId}`}
                  className="rounded border border-border bg-background text-[10px]"
                  value={groupOf.get(s.sessionId) ?? UNGROUPED}
                  onChange={(e) => assignSession(s.sessionId, e.target.value === UNGROUPED ? null : e.target.value)}
                >
                  <option value={UNGROUPED}>—</option>
                  {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                </select>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/client test -- WorkspaceSidebar`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/WorkspaceSidebar.tsx packages/client/src/components/WorkspaceSidebar.test.tsx
git commit -m "feat(desktop): add workspace-grouped session sidebar"
```

---

### Task 3: Use WorkspaceSidebar in AppShell

**Files:** Modify `packages/client/src/components/AppShell.tsx`

- [ ] **Step 1: Swap the sidebar** — in `AppShell.tsx`, replace the `import { SessionSidebar }` and its `<SessionSidebar />` usage with `WorkspaceSidebar`, routing session opening through the dock controller and marking the active session:

```tsx
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
// ...
// replace <SessionSidebar /> with:
<WorkspaceSidebar
  onOpenSession={(id) => { controller.openSession(id); dockRef.current?.openSession(id); }}
/>
```

> `controller.openSession(id)` (the engine `Controller`) sets the active session + attaches as today; `dockRef.current?.openSession(id)` focuses/creates the dock's session tab. The existing `SessionSidebar.tsx` becomes unused — leave it and its test in place (still valid) or delete both together; do not orphan a component without its test.

- [ ] **Step 2: Run full suite + typecheck + build**

Run: `pnpm --filter @cadre/client test && pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client build`
Expected: PASS. (If a stale `App`/shell test referenced `SessionSidebar` text like "+ claude", update it to the WorkspaceSidebar structure.)

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/components/AppShell.tsx
git commit -m "feat(desktop): group sessions by workspace in the shell sidebar"
```

---

### Task 4: Manual verification

- [ ] `pnpm dev:daemon` + `pnpm dev:gui`. Confirm sessions appear under "Ungrouped".
- [ ] Create a workspace (+), rename it (edit the name, blur), assign a session to it via the row dropdown → it moves under that group; reassign to "—" → back to Ungrouped.
- [ ] Click a session → opens its dock session tab (and its cwd tree).
- [ ] Delete a workspace (×) → its sessions return to Ungrouped.
- [ ] Relaunch → workspaces + assignments persist.
- [ ] Report observations; commit any fixes.

---

## Self-review notes

- Spec coverage (Plan 3): workspaces slice (create/rename/delete/assign/unassign) + persistence (T1); grouped sidebar with implicit Ungrouped + create/rename/delete/assign + session-open routing (T2); shell integration (T3); manual (T4). "Active workspace" state exists (`setActiveWorkspace`) though v1's sidebar shows all groups at once — kept minimal.
- Type consistency: `Workspace { id, name, sessionIds }` (T1) consumed by the sidebar (T2); `assignSession(sessionId, workspaceId|null)` move-semantics matches the test; `onOpenSession` prop (T2) wired in `AppShell` (T3) to both the engine `Controller.openSession` and the dock controller.
- Persistence mirrors the established `currentSettings`/`PersistedSettings` pattern; the new describe block clears localStorage like the others.
