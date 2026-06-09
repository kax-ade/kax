# Dock File Placement and Tab Navigation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Open files in the most-recently-used non-session dock (splitting a new files dock when none exists), and add a tab-activation history that powers JetBrains-style back/forward via keyboard shortcuts.

**Architecture:** State (MRU group list + navigation history) lives in the in-memory `DockController`. `DockHost` gains a thin group-aware surface; dockview specifics stay in `dockviewHost()`. `DockArea` forwards dockview activation/removal events into the controller. Keybinding values persist in the zustand store; a `useKeybindings` hook in `AppShell` dispatches to the controller.

**Tech Stack:** TypeScript, React 18, dockview 6, zustand (vanilla store + localStorage), Vitest + jsdom.

---

## Reference: spec

`docs/superpowers/specs/2026-06-09-dock-file-placement-and-navigation-design.md`

## File structure

- `src/dock/host.ts` — add `groupIdOf`, `groupIds` to `DockHost`; add `referenceGroup` to `AddPanelOpts.position`.
- `src/dock/controller.ts` — MRU groups, navigation history, `recordActivation`, `recordRemoval`, `back`, `forward`, `canGoBack`, `canGoForward`; revised `openFile`/`closeTab`.
- `src/dock/controller.test.ts` — extend fake host with groups; add placement + history tests.
- `src/dock/panels.tsx` — implement the new host methods and full position mapping in `dockviewHost()`.
- `src/components/DockArea.tsx` — wire `onDidActivePanelChange` and `onDidRemovePanel`.
- `src/store/store.ts` — `keybindings` state, persistence, defaults, `setKeybindings`.
- `src/store/store.test.ts` — keybindings default + persistence test.
- `src/hooks/useKeybindings.ts` (new) — `eventToCombo` pure helper + `useKeybindings` hook.
- `src/hooks/useKeybindings.test.ts` (new) — `eventToCombo` unit tests.
- `src/components/AppShell.tsx` — call `useKeybindings(dock, keybindings)`.

All commands run from `C:\Users\ADMIN\WebstormProjects\cadre\packages\client`.

---

### Task 1: Group-aware `DockHost` shape (interface + dockview impl + test fake)

This task changes only the *shape* of the host (no new behavior), updating every
`DockHost` implementation together so the project keeps type-checking.

**Files:**
- Modify: `src/dock/host.ts`
- Modify: `src/dock/panels.tsx`
- Modify: `src/dock/controller.test.ts`

- [ ] **Step 1: Add `referenceGroup` and group queries to the interface**

Replace the entire contents of `src/dock/host.ts` with:

```ts
export interface DockPanelRef {
  id: string;
  params: Record<string, unknown>;
  setActive(): void;
  update(params: Record<string, unknown>): void;
  setTitle(title: string): void;
}

export interface AddPanelOpts {
  id: string;
  component: "session" | "file";
  params: Record<string, unknown>;
  title?: string;
  position?: {
    referencePanel?: string;
    referenceGroup?: string;
    direction?: "left" | "right" | "above" | "below" | "within";
  };
}

export interface DockHost {
  addPanel(opts: AddPanelOpts): DockPanelRef;
  removePanel(id: string): void;
  getPanel(id: string): DockPanelRef | undefined;
  panels(): DockPanelRef[];
  /** Group id that currently holds the given panel, if it exists. */
  groupIdOf(panelId: string): string | undefined;
  /** Ids of all groups currently in the layout. */
  groupIds(): string[];
  toJSON(): unknown;
  fromJSON(layout: unknown): void;
}
```

- [ ] **Step 2: Implement `groupIdOf`, `groupIds`, and full position mapping in dockview**

In `src/dock/panels.tsx`, replace the `dockviewHost` function (the `export function dockviewHost(...) { ... }` block) with:

```tsx
export function dockviewHost(api: DockviewApi): DockHost {
  const wrap = (id: string): DockPanelRef | undefined => {
    const p = api.getPanel(id);
    if (!p) return undefined;
    return {
      id,
      params: (p.params ?? {}) as Record<string, unknown>,
      setActive: () => p.api.setActive(),
      update: (params) => p.api.updateParameters(params),
      setTitle: (title) => p.api.setTitle(title),
    };
  };
  return {
    addPanel: ({ id, component, params, title, position }) => {
      const pos = position
        ? {
            ...(position.referencePanel ? { referencePanel: position.referencePanel } : {}),
            ...(position.referenceGroup ? { referenceGroup: position.referenceGroup } : {}),
            ...(position.direction ? { direction: position.direction } : {}),
          }
        : undefined;
      api.addPanel({
        id,
        component,
        ...(title ? { title } : {}),
        params,
        ...(pos ? { position: pos } : {}),
      });
      return wrap(id)!;
    },
    removePanel: (id) => {
      const p = api.getPanel(id);
      if (p) api.removePanel(p);
    },
    getPanel: (id) => wrap(id),
    panels: () => api.panels.map((pp) => wrap(pp.id)).filter((x): x is DockPanelRef => !!x),
    groupIdOf: (panelId) => api.getPanel(panelId)?.group?.id,
    groupIds: () => api.groups.map((g) => g.id),
    toJSON: () => api.toJSON(),
    fromJSON: (layout) => api.fromJSON(layout as Parameters<DockviewApi["fromJSON"]>[0]),
  };
}
```

- [ ] **Step 3: Extend the test fake with a group model**

In `src/dock/controller.test.ts`, replace the `fakeHost` function (lines 5-26) with:

```ts
function fakeHost() {
  const panels = new Map<string, DockPanelRef & { params: Record<string, unknown>; title: string }>();
  const groupOf = new Map<string, string>();
  let groupSeq = 0;
  const calls: string[] = [];
  const host: DockHost = {
    addPanel: ({ id, params, title, position }) => {
      const gid = position?.referenceGroup ?? `g${groupSeq++}`;
      groupOf.set(id, gid);
      const ref = {
        id, params: { ...params },
        title: title ?? "",
        setActive: vi.fn(() => calls.push(`active:${id}`)),
        update: (p: Record<string, unknown>) => { ref.params = { ...ref.params, ...p }; calls.push(`update:${id}`); },
        setTitle: (t: string) => { ref.title = t; },
      };
      panels.set(id, ref); calls.push(`add:${id}@${gid}`); return ref;
    },
    removePanel: (id) => { panels.delete(id); groupOf.delete(id); calls.push(`remove:${id}`); },
    getPanel: (id) => panels.get(id),
    panels: () => [...panels.values()],
    groupIdOf: (id) => groupOf.get(id),
    groupIds: () => [...new Set(groupOf.values())],
    toJSON: () => ({ panels: [...panels.keys()] }),
    fromJSON: vi.fn(),
  };
  return { host, panels, calls, groupOf };
}
```

- [ ] **Step 4: Verify type-check and existing tests pass**

Run: `npm run typecheck`
Expected: PASS — all `DockHost` implementations now conform; the controller still compiles against the old behavior.

Run: `npx vitest run src/dock/controller.test.ts`
Expected: PASS — the three existing controller tests still pass with the new fake.

- [ ] **Step 5: Commit**

```bash
git add src/dock/host.ts src/dock/panels.tsx src/dock/controller.test.ts
git commit -m "feat(desktop): add group-aware surface to the dock host"
```

---

### Task 2: MRU placement in the controller

**Files:**
- Modify: `src/dock/controller.ts`
- Test: `src/dock/controller.test.ts`

- [ ] **Step 1: Write the failing placement tests**

In `src/dock/controller.test.ts`, add this `describe` block at the end of the file:

```ts
describe("DockController file placement", () => {
  it("splits a new files dock for the first file, never reusing the session group", () => {
    const { host, groupOf } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    c.recordActivation("session");
    c.openFile("s-1", "/p/a.ts");
    expect(groupOf.get("file:/p/a.ts")).not.toBe(groupOf.get("session"));
  });

  it("reuses the MRU non-session dock for later files", () => {
    const { host, groupOf } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    c.recordActivation("session");
    c.openFile("s-1", "/p/a.ts");
    c.recordActivation("file:/p/a.ts");
    c.openFile("s-1", "/p/b.ts");
    expect(groupOf.get("file:/p/b.ts")).toBe(groupOf.get("file:/p/a.ts"));
  });

  it("skips the session group even when it is most-recently-used", () => {
    const { host, groupOf } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    c.openFile("s-1", "/p/a.ts");
    c.recordActivation("file:/p/a.ts");
    c.recordActivation("session"); // session is now MRU
    c.openFile("s-1", "/p/c.ts");
    expect(groupOf.get("file:/p/c.ts")).toBe(groupOf.get("file:/p/a.ts"));
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/dock/controller.test.ts`
Expected: FAIL — `c.recordActivation is not a function`, and placement assertions fail.

- [ ] **Step 3: Implement MRU placement + navigation in the controller**

In `src/dock/controller.ts`, replace the whole file with:

```ts
import type { DockHost } from "./host.js";
import { fileTabLabels } from "./labels.js";

export const SESSION_PANEL_ID = "session";
export const filePanelId = (path: string): string => `file:${path}`;

export interface DockController {
  openSession(sessionId: string): void;
  openFile(sessionId: string, path: string): void;
  closeTab(id: string): void;
  /** Recompute file-tab titles (basename when unique, disambiguated on clash). */
  relabel(): void;
  /** Record that a panel became active (drives MRU group order + nav history). */
  recordActivation(panelId: string | undefined): void;
  /** Record that a panel was removed (prunes it from nav history). */
  recordRemoval(panelId: string): void;
  back(): void;
  forward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  host: DockHost;
}

export function createDockController(host: DockHost): DockController {
  const pathOf = (p: { id: string; params: Record<string, unknown> }) =>
    String((p.params as { path?: string }).path ?? p.id.slice(5));

  let mruGroups: string[] = [];
  let entries: string[] = [];
  let cursor = -1;
  let navigating = false;

  function relabel() {
    const filePanels = host.panels().filter((p) => p.id.startsWith("file:"));
    const labels = fileTabLabels(filePanels.map(pathOf));
    for (const p of filePanels) {
      const label = labels.get(pathOf(p));
      if (label) p.setTitle(label);
    }
  }

  function recordActivation(panelId: string | undefined) {
    if (!panelId) return;
    const gid = host.groupIdOf(panelId);
    if (gid) mruGroups = [gid, ...mruGroups.filter((g) => g !== gid)];
    if (navigating) return;
    if (entries[cursor] === panelId) return;
    entries = [...entries.slice(0, cursor + 1), panelId];
    cursor = entries.length - 1;
  }

  function recordRemoval(panelId: string) {
    let newCursor = cursor;
    const next: string[] = [];
    entries.forEach((e, i) => {
      if (e === panelId) { if (i <= cursor) newCursor--; }
      else next.push(e);
    });
    entries = next;
    cursor = Math.max(-1, Math.min(newCursor, entries.length - 1));
    relabel();
  }

  function activateCurrent() {
    const id = entries[cursor];
    const panel = host.getPanel(id);
    if (!panel) return;
    navigating = true;
    panel.setActive();
    navigating = false;
  }

  return {
    host,
    openSession(sessionId) {
      const existing = host.getPanel(SESSION_PANEL_ID);
      if (existing) {
        if (existing.params.sessionId !== sessionId) existing.update({ sessionId });
        existing.setActive();
      } else {
        host.addPanel({ id: SESSION_PANEL_ID, component: "session", params: { sessionId }, title: "Session" }).setActive();
      }
    },
    openFile(sessionId, path) {
      const id = filePanelId(path);
      const existing = host.getPanel(id);
      if (existing) { existing.setActive(); return; }
      const title = path.split("/").pop() ?? path;
      const sessionGroup = host.groupIdOf(SESSION_PANEL_ID);
      const live = new Set(host.groupIds());
      const target = mruGroups.find((g) => g !== sessionGroup && live.has(g));
      const position = target
        ? ({ referenceGroup: target, direction: "within" } as const)
        : ({ direction: "right" } as const);
      host.addPanel({ id, component: "file", params: { sessionId, path }, title, position }).setActive();
      relabel();
    },
    closeTab(id) { host.removePanel(id); recordRemoval(id); },
    relabel,
    recordActivation,
    recordRemoval,
    back() {
      if (cursor <= 0) return;
      cursor--;
      activateCurrent();
    },
    forward() {
      if (cursor >= entries.length - 1) return;
      cursor++;
      activateCurrent();
    },
    canGoBack: () => cursor > 0,
    canGoForward: () => cursor >= 0 && cursor < entries.length - 1,
  };
}
```

- [ ] **Step 4: Run the placement tests to verify they pass**

Run: `npx vitest run src/dock/controller.test.ts`
Expected: PASS — all existing tests plus the three new placement tests.

- [ ] **Step 5: Verify type-check passes**

Run: `npm run typecheck`
Expected: PASS — `DockArea` still calls only `relabel` (unchanged), so the new controller methods compile without consumers yet.

- [ ] **Step 6: Commit**

```bash
git add src/dock/controller.ts src/dock/controller.test.ts
git commit -m "feat(desktop): open files in MRU non-session dock"
```

---

### Task 3: Navigation history (back/forward)

**Files:**
- Test: `src/dock/controller.test.ts`

(The implementation already landed in Task 2; this task locks the history behavior down with tests.)

- [ ] **Step 1: Write the failing history tests**

In `src/dock/controller.test.ts`, add this `describe` block at the end of the file:

```ts
describe("DockController navigation history", () => {
  function setup() {
    const { host, calls } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1"); c.recordActivation("session");
    c.openFile("s-1", "/a"); c.recordActivation("file:/a");
    c.openFile("s-1", "/b"); c.recordActivation("file:/b");
    return { c, calls };
  }

  it("steps back and forward through activated tabs", () => {
    const { c, calls } = setup();
    expect(c.canGoBack()).toBe(true);
    expect(c.canGoForward()).toBe(false);
    c.back();
    expect(calls).toContain("active:file:/a");
    c.back();
    expect(calls).toContain("active:session");
    expect(c.canGoBack()).toBe(false);
    c.forward();
    expect(c.canGoForward()).toBe(true);
  });

  it("does not record activations triggered by back/forward", () => {
    const { c } = setup();
    c.back(); // -> /a
    c.recordActivation("file:/a"); // dockview echo of the programmatic activation
    expect(c.canGoForward()).toBe(true); // still pointing mid-history, /b not truncated
  });

  it("truncates forward history when a new tab is opened after going back", () => {
    const { c } = setup();
    c.back(); // -> /a, /b is now ahead
    c.openFile("s-1", "/d"); c.recordActivation("file:/d");
    expect(c.canGoForward()).toBe(false); // /b was truncated
    c.back();
    c.back();
    expect(c.canGoBack()).toBe(false); // session, /a, /d only
  });

  it("prunes a closed tab from history and clamps the cursor", () => {
    const { c } = setup();
    c.closeTab("file:/b");
    expect(c.canGoForward()).toBe(false);
    c.back();
    expect(c.canGoBack()).toBe(false); // history is now [session, /a], cursor at /a -> back to session
  });
});
```

- [ ] **Step 2: Run the history tests to verify they pass**

Run: `npx vitest run src/dock/controller.test.ts`
Expected: PASS — the Task 2 implementation satisfies these.

If any fail, fix `recordActivation`/`recordRemoval`/`back`/`forward` in `src/dock/controller.ts` until green; do not change the tests.

- [ ] **Step 3: Commit**

```bash
git add src/dock/controller.test.ts
git commit -m "test(desktop): lock down dock tab navigation history"
```

---

### Task 4: Forward dockview activation + removal events to the controller

**Files:**
- Modify: `src/components/DockArea.tsx`

- [ ] **Step 1: Wire activation + removal events in DockArea**

In `src/components/DockArea.tsx`, inside `handleReady`, replace these two lines:

```tsx
    api.onDidAddPanel(() => controller.relabel());
    api.onDidRemovePanel(() => controller.relabel());
```

with:

```tsx
    api.onDidAddPanel(() => controller.relabel());
    api.onDidRemovePanel((panel) => controller.recordRemoval(panel.id));
    api.onDidActivePanelChange((panel) => controller.recordActivation(panel?.id));
```

- [ ] **Step 2: Verify type-check passes**

Run: `npm run typecheck`
Expected: PASS — `DockArea` now calls `recordRemoval`/`recordActivation`, which exist on the controller from Task 2.

- [ ] **Step 3: Run the full test suite**

Run: `npm run test`
Expected: PASS — no regressions.

- [ ] **Step 4: Commit**

```bash
git add src/components/DockArea.tsx
git commit -m "feat(desktop): forward dockview group + activation events to controller"
```

---

### Task 5: Persist keybindings in the store

**Files:**
- Modify: `src/store/store.ts`
- Test: `src/store/store.test.ts`

- [ ] **Step 1: Write the failing keybindings test**

In `src/store/store.test.ts`, add this `describe` block at the end of the file:

```ts
describe("keybindings slice", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("defaults nav shortcuts and persists setKeybindings", () => {
    const store = createSessionStore();
    expect(store.getState().keybindings).toEqual({ navBack: "Alt+ArrowLeft", navForward: "Alt+ArrowRight" });
    store.getState().setKeybindings({ navBack: "Ctrl+[", navForward: "Ctrl+]" });
    expect(createSessionStore().getState().keybindings).toEqual({ navBack: "Ctrl+[", navForward: "Ctrl+]" });
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run src/store/store.test.ts`
Expected: FAIL — `keybindings` is undefined and `setKeybindings` is not a function.

- [ ] **Step 3: Add the keybindings type, defaults, state, persistence, and setter**

In `src/store/store.ts`:

(a) After the `Workspace` interface (line 8), add:

```ts
export interface KeyBindings { navBack: string; navForward: string }

export const DEFAULT_KEYBINDINGS: KeyBindings = { navBack: "Alt+ArrowLeft", navForward: "Alt+ArrowRight" };
```

(b) In `interface SessionState`, after `activeWorkspaceId?: string;` (line 27), add:

```ts
  keybindings: KeyBindings;
```

and after `setActiveWorkspace(id: string | undefined): void;` (line 45), add:

```ts
  setKeybindings(bindings: KeyBindings): void;
```

(c) In `interface PersistedSettings`, after `workspaces: Workspace[];` (line 58), add:

```ts
  keybindings: KeyBindings;
```

(d) In `loadSettings`, add `keybindings: DEFAULT_KEYBINDINGS,` to the `fallback` object (after `workspaces: [],`).

(e) In `currentSettings`, add `keybindings: s.keybindings` to the returned object.

(f) In `createSessionStore`'s returned state object, after `workspaces: initial.workspaces,` (line 115), add:

```ts
    keybindings: initial.keybindings,
```

(g) After the `setActiveWorkspace` setter (line 159), add:

```ts
    setKeybindings: (bindings) => { set({ keybindings: bindings }); saveSettings(currentSettings(get)); },
```

- [ ] **Step 4: Run the keybindings test to verify it passes**

Run: `npx vitest run src/store/store.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/store/store.ts src/store/store.test.ts
git commit -m "feat(desktop): persist editable nav keybindings in settings"
```

---

### Task 6: `eventToCombo` helper and `useKeybindings` hook

**Files:**
- Create: `src/hooks/useKeybindings.ts`
- Create: `src/hooks/useKeybindings.test.ts`

- [ ] **Step 1: Write the failing `eventToCombo` test**

Create `src/hooks/useKeybindings.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { eventToCombo } from "./useKeybindings.js";

describe("eventToCombo", () => {
  it("serializes a plain key", () => {
    expect(eventToCombo(new KeyboardEvent("keydown", { key: "ArrowLeft" }))).toBe("ArrowLeft");
  });

  it("prefixes modifiers in a stable order", () => {
    expect(eventToCombo(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true }))).toBe("Alt+ArrowLeft");
    expect(eventToCombo(new KeyboardEvent("keydown", { key: "]", ctrlKey: true }))).toBe("Ctrl+]");
    expect(
      eventToCombo(new KeyboardEvent("keydown", { key: "K", ctrlKey: true, shiftKey: true })),
    ).toBe("Ctrl+Shift+K");
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run src/hooks/useKeybindings.test.ts`
Expected: FAIL — cannot find module `./useKeybindings.js`.

- [ ] **Step 3: Implement the helper and hook**

Create `src/hooks/useKeybindings.ts`:

```ts
import { useEffect } from "react";
import type { DockController } from "../dock/controller.js";
import type { KeyBindings } from "../store/store.js";

/** Serialize a keyboard event to a combo string, e.g. "Ctrl+Shift+K". */
export function eventToCombo(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  parts.push(e.key);
  return parts.join("+");
}

/** Dispatch configured nav shortcuts to the dock controller's back/forward. */
export function useKeybindings(dock: DockController | null, bindings: KeyBindings): void {
  useEffect(() => {
    if (!dock) return;
    function onKey(e: KeyboardEvent) {
      const combo = eventToCombo(e);
      if (combo === bindings.navBack) { e.preventDefault(); dock!.back(); }
      else if (combo === bindings.navForward) { e.preventDefault(); dock!.forward(); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dock, bindings.navBack, bindings.navForward]);
}
```

- [ ] **Step 4: Run the helper test to verify it passes**

Run: `npx vitest run src/hooks/useKeybindings.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hooks/useKeybindings.ts src/hooks/useKeybindings.test.ts
git commit -m "feat(desktop): add keybinding combo helper and dispatch hook"
```

---

### Task 7: Wire the hook into AppShell

**Files:**
- Modify: `src/components/AppShell.tsx`

- [ ] **Step 1: Import the hook and the session-state selector usage**

In `src/components/AppShell.tsx`, add this import after the existing component imports (after the `DockArea` import line):

```tsx
import { useKeybindings } from "../hooks/useKeybindings.js";
```

- [ ] **Step 2: Read keybindings and activate the hook**

In `AppShell`, after the line `const session = useSessionState((s) => (activeId ? s.sessions.get(activeId) : undefined));`, add:

```tsx
  const keybindings = useSessionState((s) => s.keybindings);
  useKeybindings(dock, keybindings);
```

- [ ] **Step 3: Verify type-check passes**

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 4: Run the full test suite**

Run: `npm run test`
Expected: PASS — no regressions.

- [ ] **Step 5: Commit**

```bash
git add src/components/AppShell.tsx
git commit -m "feat(desktop): enable nav keyboard shortcuts in app shell"
```

---

### Task 8: Manual verification

**Files:** none (manual)

- [ ] **Step 1: Launch the app**

Run: `npm run dev` (or `npm run tauri dev`) and open a session.

- [ ] **Step 2: Verify placement**

- Open a file from the tree → it opens in a new files dock beside the session (not inside the session dock).
- Open a second file → it opens as a tab in the **same** files dock, not a new split.
- Click the session tab, then open a third file → it still lands in the files dock (session is skipped).

- [ ] **Step 3: Verify navigation**

- Activate several tabs, then press `Alt+Left` repeatedly → focus walks back through previously activated tabs (including the session tab).
- Press `Alt+Right` → focus walks forward again.
- Close a tab you visited, then navigate back → it is skipped (not reopened), no error.

- [ ] **Step 4: Note any deviations**

If behavior differs from the spec, capture the discrepancy and revisit the relevant task before marking the plan complete.

---

## Future (out of scope, designed-for)

- Top-toolbar navigation dropdown (back/forward buttons + clickable history list) — consume `back()`, `forward()`, `canGoBack()`, `canGoForward()`.
- Shortcut-editing UI — edit the persisted `keybindings` values via `setKeybindings`.
- Reopen-closed-file on back navigation.
