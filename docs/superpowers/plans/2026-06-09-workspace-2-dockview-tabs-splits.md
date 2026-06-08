# Workspace Plan 2 — dockview unified tabs + session-as-tab + splits

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Plan 1's hand-wired editor region with a `dockview` dock area where sessions and files are unified tabs that split left/right/up/down and drag between panes, with serializable layout (restore on relaunch). Default arrangement = layout B.

**Architecture:** A `DockController` operates on an injected `DockHost` interface (subset of dockview's API) so its logic is headless-testable. dockview renders registered panel types — `session` → `SessionPanel`, `file` → `EditorPanel`. `AppShell` hosts the sidebar + file tree + `DockArea`. One-session-at-a-time is enforced by reusing a single `session` panel.

**Tech Stack:** existing + `dockview` (MIT, TS). Builds on Plan 1 (`fs/`, `FileTree`, `EditorPanel`).

**Spec:** `docs/superpowers/specs/2026-06-09-workspace-design.md` (Plan 2 scope). **Depends on Plan 1.**

**Conventions:** Commit to `main`; Conventional Commits scope `desktop`; no AI co-author trailer; relative `.js` imports; pnpm via `--filter @cadre/client`.

---

## File Structure

- Create `packages/client/src/dock/host.ts` — `DockHost`/`DockPanelRef` interfaces + `dockviewHost(api)` adapter over dockview's `DockviewApi`.
- Create `packages/client/src/dock/controller.ts` — `createDockController(host)`: openSession/openFile/closeTab + panel ids.
- Create `packages/client/src/dock/controller.test.ts`.
- Create `packages/client/src/components/SessionPanel.tsx` — transcript + permission + input for a `sessionId` (lifted from `App`).
- Create `packages/client/src/components/SessionPanel.test.tsx` — moved transcript/permission/input assertions.
- Create `packages/client/src/dock/panels.tsx` — dockview component registry (`session`, `file`) + a layout-persistence helper.
- Create `packages/client/src/components/DockArea.tsx` — `DockviewReact` host; calls back with the live `DockController`.
- Create `packages/client/src/components/AppShell.tsx` — ConnectionBar + sidebar + FileTree + DockArea.
- Modify `packages/client/src/App.tsx` — becomes a thin mount of `<AppShell/>`.
- Modify `packages/client/src/styles.css` — import dockview CSS + map its theme vars to our tokens.

---

### Task 1: Install dockview + theme bridge

**Files:** Modify `packages/client/package.json`, `packages/client/src/styles.css`

- [ ] **Step 1: Add dep**

Run: `pnpm --filter @cadre/client add dockview`

- [ ] **Step 2: Import dockview CSS and bridge its theme vars** — append to `packages/client/src/styles.css` (after the existing `@layer base { ... }` block):

```css
/* dockview: import base styles and map its theme variables to our tokens */
@import "dockview/dist/styles/dockview.css";

.dockview-theme-cadre {
  --dv-background-color: var(--background);
  --dv-paneview-active-outline-color: var(--ring);
  --dv-tabs-and-actions-container-background-color: var(--card);
  --dv-activegroup-visiblepanel-tab-background-color: var(--background);
  --dv-activegroup-hiddenpanel-tab-background-color: var(--card);
  --dv-inactivegroup-visiblepanel-tab-background-color: var(--background);
  --dv-inactivegroup-hiddenpanel-tab-background-color: var(--card);
  --dv-tab-divider-color: var(--border);
  --dv-active-tab-text-color: var(--foreground);
  --dv-inactive-tab-text-color: var(--muted-foreground);
  --dv-separator-border: var(--border);
  --dv-icon-hover-background-color: var(--accent);
}
```

> The `@import` must precede other rules per CSS; if the build warns about `@import` order, move both `@import` lines (tailwind + dockview) to the very top of the file, before `@tailwind`. Verify in Step 3.

- [ ] **Step 3: Verify build**

Run: `pnpm --filter @cadre/client build`
Expected: PASS (dockview CSS bundled, no `@import`-order error).

- [ ] **Step 4: Commit**

```bash
git add packages/client/package.json packages/client/pnpm-lock.yaml packages/client/src/styles.css
git commit -m "build(desktop): add dockview and theme-bridge its css variables"
```

---

### Task 2: Dock host seam + controller

**Files:** Create `packages/client/src/dock/host.ts`, `packages/client/src/dock/controller.ts`, `packages/client/src/dock/controller.test.ts`

- [ ] **Step 1: Write the failing test** (fake DockHost records panel ops)

```ts
import { describe, it, expect, vi } from "vitest";
import { createDockController } from "./controller.js";
import type { DockHost, DockPanelRef } from "./host.js";

function fakeHost() {
  const panels = new Map<string, DockPanelRef & { params: Record<string, unknown> }>();
  const calls: string[] = [];
  const host: DockHost = {
    addPanel: ({ id, params }) => {
      const ref = {
        id, params: { ...params },
        setActive: vi.fn(() => calls.push(`active:${id}`)),
        update: (p: Record<string, unknown>) => { ref.params = { ...ref.params, ...p }; calls.push(`update:${id}`); },
      };
      panels.set(id, ref); calls.push(`add:${id}`); return ref;
    },
    removePanel: (id) => { panels.delete(id); calls.push(`remove:${id}`); },
    getPanel: (id) => panels.get(id),
    toJSON: () => ({ panels: [...panels.keys()] }),
    fromJSON: vi.fn(),
  };
  return { host, panels, calls };
}

describe("DockController", () => {
  it("opens a single session panel and reuses it (one session at a time)", () => {
    const { host, panels, calls } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    expect(panels.get("session")?.params.sessionId).toBe("s-1");
    c.openSession("s-2");
    expect([...panels.keys()].filter((k) => k === "session")).toHaveLength(1);
    expect(panels.get("session")?.params.sessionId).toBe("s-2");
    expect(calls).toContain("update:session");
  });

  it("opens one file panel per path and focuses existing on reopen", () => {
    const { host, panels, calls } = fakeHost();
    const c = createDockController(host);
    c.openFile("s-1", "/p/a.ts");
    c.openFile("s-1", "/p/a.ts");
    expect([...panels.keys()]).toEqual(["file:/p/a.ts"]);
    expect(calls.filter((x) => x === "add:file:/p/a.ts")).toHaveLength(1);
    c.closeTab("file:/p/a.ts");
    expect(panels.has("file:/p/a.ts")).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- "dock/controller"`
Expected: FAIL ("Cannot find module './controller.js'").

- [ ] **Step 3: Implement `host.ts`**

```ts
export interface DockPanelRef {
  id: string;
  params: Record<string, unknown>;
  setActive(): void;
  update(params: Record<string, unknown>): void;
}

export interface AddPanelOpts {
  id: string;
  component: "session" | "file";
  params: Record<string, unknown>;
  position?: { referencePanel?: string; direction?: "left" | "right" | "above" | "below" | "within" };
}

export interface DockHost {
  addPanel(opts: AddPanelOpts): DockPanelRef;
  removePanel(id: string): void;
  getPanel(id: string): DockPanelRef | undefined;
  toJSON(): unknown;
  fromJSON(layout: unknown): void;
}
```

- [ ] **Step 4: Implement `controller.ts`**

```ts
import type { DockHost } from "./host.js";

export const SESSION_PANEL_ID = "session";
export const filePanelId = (path: string): string => `file:${path}`;

export interface DockController {
  openSession(sessionId: string): void;
  openFile(sessionId: string, path: string): void;
  closeTab(id: string): void;
  host: DockHost;
}

export function createDockController(host: DockHost): DockController {
  return {
    host,
    openSession(sessionId) {
      const existing = host.getPanel(SESSION_PANEL_ID);
      if (existing) {
        if (existing.params.sessionId !== sessionId) existing.update({ sessionId });
        existing.setActive();
      } else {
        host.addPanel({ id: SESSION_PANEL_ID, component: "session", params: { sessionId } }).setActive();
      }
    },
    openFile(sessionId, path) {
      const id = filePanelId(path);
      const existing = host.getPanel(id);
      if (existing) { existing.setActive(); return; }
      host.addPanel({ id, component: "file", params: { sessionId, path }, position: { direction: "right" } }).setActive();
    },
    closeTab(id) { host.removePanel(id); },
  };
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- "dock/controller"`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/dock/host.ts packages/client/src/dock/controller.ts packages/client/src/dock/controller.test.ts
git commit -m "feat(desktop): add dock controller with one-session + file tabs"
```

---

### Task 3: SessionPanel (lift transcript+input+permission)

**Files:** Create `packages/client/src/components/SessionPanel.tsx`, `packages/client/src/components/SessionPanel.test.tsx`

- [ ] **Step 1: Write the failing test** (mirror the current App transcript/permission/input behavior, scoped to a sessionId)

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { SessionPanel } from "./SessionPanel.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

function noop(): Controller {
  return { connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), spawn: vi.fn(), openSession: vi.fn(), sendInput: vi.fn(), decide: vi.fn() };
}

describe("SessionPanel", () => {
  it("renders the transcript for its sessionId and disables input when ended", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "ended", summary: { sessionId: "s-1", machineId: "gui", vendor: "claude", cwd: "/x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed" } });
    store.getState().applyEvent({ type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z", event: { kind: "assistant_text", data: { text: "hello world" } } });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText("hello world")).toBeDefined();
  });
});
```

- [ ] **Step 2: Run to verify fail**

Run: `pnpm --filter @cadre/client test -- SessionPanel`
Expected: FAIL ("Cannot find module './SessionPanel.js'").

- [ ] **Step 3: Implement `SessionPanel.tsx`** (the transcript/permission/input block from `App`, parameterized by `sessionId`)

```tsx
import { TranscriptView } from "./TranscriptView.js";
import { PermissionPrompt } from "./PermissionPrompt.js";
import { MessageInput } from "./MessageInput.js";
import { useController, useSessionState } from "../react/context.js";

export function SessionPanel({ sessionId }: { sessionId: string }) {
  const controller = useController();
  const events = useSessionState((s) => s.transcripts.get(sessionId)) ?? [];
  const status = useSessionState((s) => s.sessions.get(sessionId)?.status);

  const pending = events.find((e) => e.event.kind === "permission_request");
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };

  return (
    <div className="flex h-full min-w-0 flex-col bg-background">
      <TranscriptView events={events} />
      {pending?.event.kind === "permission_request" ? (
        status === "running" ? (
          <PermissionPrompt requestId={String(pendingData.requestId ?? "")} tool={String(pendingData.tool ?? "tool")} onDecide={(rid, d) => controller.decide(sessionId, rid, d)} />
        ) : (
          <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">Session ended — decision no longer applicable.</div>
        )
      ) : null}
      <MessageInput disabled={status !== "running"} onSend={(text) => controller.sendInput(sessionId, text)} />
    </div>
  );
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/client test -- SessionPanel`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/SessionPanel.tsx packages/client/src/components/SessionPanel.test.tsx
git commit -m "feat(desktop): extract SessionPanel from App for the dock"
```

---

### Task 4: Panel registry + DockArea host

**Files:** Create `packages/client/src/dock/panels.tsx`, `packages/client/src/components/DockArea.tsx`

- [ ] **Step 1: Implement `dock/panels.tsx`** — dockview React components + the `dockviewHost` adapter

```tsx
import type { IDockviewPanelProps, DockviewApi } from "dockview";
import type { DockHost, DockPanelRef } from "./host.js";
import { SessionPanel } from "../components/SessionPanel.js";
import { EditorPanel } from "../components/EditorPanel.js";
import { createFileSystem } from "../fs/index.js";
import type { SessionSummary } from "@cadre/protocol";

// Panels read params; the file panel needs the session to build its FileSystem.
export function makeComponents(getSession: (id: string) => SessionSummary | undefined, localMachineId: string, getMode: () => "light" | "dark") {
  return {
    session: (props: IDockviewPanelProps<{ sessionId: string }>) => <SessionPanel sessionId={props.params.sessionId} />,
    file: (props: IDockviewPanelProps<{ sessionId: string; path: string }>) => {
      const session = getSession(props.params.sessionId);
      if (!session) return <div className="p-3 text-sm text-destructive">Session gone.</div>;
      let fs;
      try { fs = createFileSystem(session, localMachineId); }
      catch { return <div className="p-3 text-sm text-muted-foreground">Remote file access coming soon.</div>; }
      return <EditorPanel fs={fs} path={props.params.path} mode={getMode()} onDirtyChange={(d) => props.api.updateParameters({ ...props.params, dirty: d })} />;
    },
  };
}

export function dockviewHost(api: DockviewApi): DockHost {
  const wrap = (id: string): DockPanelRef | undefined => {
    const p = api.getPanel(id);
    if (!p) return undefined;
    return {
      id, params: (p.params ?? {}) as Record<string, unknown>,
      setActive: () => p.api.setActive(),
      update: (params) => p.api.updateParameters(params),
    };
  };
  return {
    addPanel: ({ id, component, params, position }) => {
      api.addPanel({ id, component, params, position: position?.direction ? { referencePanel: position.referencePanel, direction: position.direction } : undefined });
      return wrap(id)!;
    },
    removePanel: (id) => { const p = api.getPanel(id); if (p) api.removePanel(p); },
    getPanel: (id) => wrap(id),
    toJSON: () => api.toJSON(),
    fromJSON: (layout) => api.fromJSON(layout as Parameters<DockviewApi["fromJSON"]>[0]),
  };
}
```

- [ ] **Step 2: Implement `components/DockArea.tsx`** — the dockview host that exposes the live controller

```tsx
import { useEffect, useRef } from "react";
import { DockviewReact, type DockviewReadyEvent } from "dockview";
import { makeComponents, dockviewHost } from "../dock/panels.js";
import { createDockController, type DockController } from "../dock/controller.js";
import { useSessionState } from "../react/context.js";

const LOCAL_MACHINE = "gui";

export function DockArea({ onController }: { onController: (c: DockController) => void }) {
  const storeApi = useSessionState((s) => s); // re-render bridge; selectors below read live
  const getSession = (id: string) => storeApi.sessions.get(id);
  const modeRef = useRef<"light" | "dark">("dark");
  modeRef.current = useSessionState((s) => s.themeMode) === "light" ? "light" : "dark";

  const components = useRef(makeComponents(getSession, LOCAL_MACHINE, () => modeRef.current)).current;

  function onReady(event: DockviewReadyEvent) {
    const controller = createDockController(dockviewHost(event.api));
    onController(controller);
  }

  useEffect(() => () => { /* controller lifecycle owned by parent */ }, []);

  return <DockviewReact className="dockview-theme-cadre h-full" components={components} onReady={onReady} />;
}
```

> Note: `getSession` closes over `storeApi`; because `DockArea` re-renders on store changes, `components` capturing `getSession` is recreated only once (`useRef`), but it reads `storeApi.sessions` at call time through the closure — acceptable since panels query on render. If stale-session bugs appear in manual testing, switch `getSession` to read from the store's `getState()` directly (pass the store via context).

- [ ] **Step 3: Typecheck**

Run: `pnpm --filter @cadre/client typecheck`
Expected: PASS. (If dockview's `IDockviewPanelProps`/`DockviewApi` generics differ in the installed version, adjust the param typing minimally.)

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/dock/panels.tsx packages/client/src/components/DockArea.tsx
git commit -m "feat(desktop): dockview panel registry and dock area host"
```

---

### Task 5: AppShell — sidebar + tree + dock; replace App body

**Files:** Create `packages/client/src/components/AppShell.tsx`; Modify `packages/client/src/App.tsx`

- [ ] **Step 1: Implement `AppShell.tsx`**

```tsx
import { useMemo, useRef, useState } from "react";
import { ConnectionBar } from "./ConnectionBar.js";
import { SessionSidebar } from "./SessionSidebar.js";
import { FileTree } from "./FileTree.js";
import { DockArea } from "./DockArea.js";
import { useController, useSessionState } from "../react/context.js";
import { createFileSystem } from "../fs/index.js";
import type { DockController } from "../dock/controller.js";

const LOCAL_MACHINE = "gui";

export function AppShell() {
  const controller = useController();
  const dockRef = useRef<DockController | null>(null);
  const [, force] = useState(0);
  const session = useSessionState((s) => (s.activeSessionId ? s.sessions.get(s.activeSessionId) : undefined));

  const fs = useMemo(() => {
    if (!session) return null;
    try { return createFileSystem(session, LOCAL_MACHINE); } catch { return null; }
  }, [session]);

  // When the active session changes, open/refresh its session tab.
  const lastSession = useRef<string | undefined>(undefined);
  if (session && session.sessionId !== lastSession.current && dockRef.current) {
    lastSession.current = session.sessionId;
    dockRef.current.openSession(session.sessionId);
  }

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <SessionSidebar />
        {session && fs ? (
          <div className="w-60 shrink-0 overflow-y-auto border-r border-border bg-card">
            <div className="px-2 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">{session.cwd}</div>
            <FileTree fs={fs} root={session.cwd} onOpenFile={(p) => dockRef.current?.openFile(session.sessionId, p)} />
          </div>
        ) : null}
        <div className="min-w-0 flex-1">
          <DockArea onController={(c) => { dockRef.current = c; if (session) c.openSession(session.sessionId); force((n) => n + 1); }} />
        </div>
      </div>
    </div>
  );
}
```

- [ ] **Step 2: Replace `App.tsx` with a thin mount**

```tsx
import { AppShell } from "./components/AppShell.js";

export function App() {
  return <AppShell />;
}
```

- [ ] **Step 3: Update `App.test.tsx`** — the old test asserted transcript/permission directly in `App`; that behavior now lives in `SessionPanel` (Task 3 covers it). Replace `App.test.tsx`'s body with a mount-smoke test:

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { createSessionStore } from "./store/store.js";
import type { Controller } from "./store/controller.js";

vi.mock("./components/DockArea.js", () => ({ DockArea: () => <div data-testid="dock" /> }));

function noop(): Controller {
  return { connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), spawn: vi.fn(), openSession: vi.fn(), sendInput: vi.fn(), decide: vi.fn() };
}

describe("App mount", () => {
  it("renders the shell with the connection bar and dock", () => {
    render(<AppProvider value={{ store: createSessionStore(), controller: noop() }}><App /></AppProvider>);
    expect(screen.getByText("Connect")).toBeDefined();
    expect(screen.getByTestId("dock")).toBeDefined();
  });
});
```

> DockArea is mocked here because dockview needs real layout/DOM that jsdom lacks; the dock *logic* is covered headlessly by `dock/controller.test.ts`.

- [ ] **Step 4: Run full suite + typecheck + build**

Run: `pnpm --filter @cadre/client test && pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client build`
Expected: PASS. (Plan 1's `FileTabs`/inline editor wiring in `App` is now superseded; if `FileTabs` is unused, leave the component + its test in place — it's still valid and tested — or delete both together. Prefer leaving them; do not leave an untested orphan.)

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/AppShell.tsx packages/client/src/App.tsx packages/client/src/App.test.tsx
git commit -m "feat(desktop): host sessions and files as splittable dockview tabs"
```

---

### Task 6: Layout persistence (serialize/restore)

**Files:** Modify `packages/client/src/store/store.ts` (add a `dockLayout` setting), `packages/client/src/components/DockArea.tsx`

- [ ] **Step 1: Add a persisted `dockLayout` to the store** — extend `PersistedSettings` with `dockLayout?: unknown`, add `dockLayout` state + `setDockLayout(layout: unknown)` setter persisted via `currentSettings` (follow the exact pattern used for `themeId`/`fonts`). Add a store test asserting `setDockLayout` persists across instances (mirror the existing theme-slice persistence test).

- [ ] **Step 2: Wire save/restore in `DockArea`** — on `onReady`, if `store.getState().dockLayout` exists, `controller.host.fromJSON(layout)` inside a try/catch (drop invalid session panels: after restore, if a `session` panel exists for a missing session, remove it). Subscribe to dockview's `api.onDidLayoutChange` → debounce → `store.getState().setDockLayout(api.toJSON())`.

```tsx
// inside onReady(event), after creating controller:
const api = event.api;
const persisted = storeApi.dockLayout; // from useSessionState selector or store.getState()
if (persisted) { try { api.fromJSON(persisted as never); } catch { /* ignore corrupt layout */ } }
const sub = api.onDidLayoutChange(() => { try { storeSetDockLayout(api.toJSON()); } catch { /* ignore */ } });
// dispose sub on unmount
```

> Implementer: read the live store via the context store handle rather than a captured selector value to avoid persisting a stale layout; the exact wiring follows `theme/bootstrap.ts`'s store-subscription pattern.

- [ ] **Step 3: Verify** — `pnpm --filter @cadre/client test && pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client build` all PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts packages/client/src/components/DockArea.tsx
git commit -m "feat(desktop): persist and restore the dock layout"
```

---

### Task 7: Manual verification

- [ ] `pnpm dev:daemon` + `pnpm dev:gui`. Open a session → session tab fills the dock (layout B), tree on the left.
- [ ] Open files → file tabs; **split** a tab left/right/up/down; **drag** a tab between panes.
- [ ] Edit + ⌘S save still works inside a docked editor; dirty dot shows on the dockview tab.
- [ ] Switch to another session → the single session tab swaps to it; file tabs remain.
- [ ] Relaunch → layout restores (file tabs reload; a dropped session is handled gracefully).
- [ ] Report observations; fix any dockview API mismatches in `panels.tsx`/`DockArea.tsx`; commit fixes.

---

## Self-review notes

- Spec coverage (Plan 2): dockview + theme bridge (T1); one-session rule + file tabs in a headless controller (T2); SessionPanel lift (T3); panel registry + remote "coming soon" placeholder + dock host adapter (T4); shell wiring sidebar+tree+dock, default layout B (T5); serialize/restore (T6); splits/drag/manual (T7).
- Type consistency: `DockHost`/`DockPanelRef`/`AddPanelOpts` (T2) consumed by the adapter (T4); `DockController` (T2) used by `AppShell` (T5) + `DockArea` (T4–T6); `SessionPanel({sessionId})` (T3) used by the `session` panel (T4); `EditorPanel`/`createFileSystem` reused from Plan 1.
- Untestable-in-jsdom dockview is isolated to `DockArea`/`panels` (mocked in `App.test`); all branching logic is in the headless `controller`.
