# Workspace, File Tree & Editor — Design

> Status: Approved · Date: 2026-06-09 · Component: `desktop` / `client` (DESIGN.md §4.4, §11) · Phase 1b follow-up

## Purpose

Add a **workspace** layer and an integrated **file tree + code editor** to the
`@cadre/client` desktop GUI. A workspace is a user-defined grouping of agent
sessions. When a session is open, the GUI renders the file system tree of that
session's `cwd`, and the user can open files from it as **editor tabs** to view
and edit. Sessions and files are unified as **tabs in a splittable dock area**
(split left/right/up/down), so a session transcript and one or more files can be
arranged side by side.

This is a presentation-layer feature. It adds **no business logic** to the
engine for v1 (workspaces are client-side; file access uses the local
filesystem). The thin-client thesis is preserved: the only future engine
addition — a filesystem-over-protocol surface for remote sessions — is
**designed for but not built** here.

## Constraints & decisions

- **Workspace = free-form session group, GUI-local.** A workspace is a named
  bucket of sessions (`{ id, name, sessionIds[] }`); members may have unrelated
  `cwd`s. Workspaces are persisted client-side (same localStorage pattern as
  the theme settings); sessions themselves still come from the daemon's
  `session.list`. No protocol/daemon change for workspaces in v1. (Shared,
  daemon-owned workspaces are a multi-human / Phase 3 concern.)
- **Filesystem access is a hybrid behind one seam.** A `FileSystem` interface
  abstracts directory/file reads and writes. v1 ships a **local** implementation
  (Tauri `plugin-fs`) used when the session runs on the same machine as the GUI
  (always true in v1, since the daemon is local). A **remote** implementation
  (filesystem-over-protocol) is **deferred** to multi-machine (Phase 5) but the
  interface + selection factory exist now so it slots in without touching
  callers. The protocol must be designed later for **security and speed**
  (server-side cwd sandboxing, lazy/paged directory reads, size limits).
- **Path sandboxing.** Every `FileSystem` path is validated to live under the
  active session's `cwd` (reject `..` escapes / absolute paths outside cwd) at
  the client layer; the future protocol impl enforces the same server-side.
- **Unified tabs + splits via `dockview`.** The dock area uses the `dockview`
  library (MIT, TypeScript). Two registered panel types — `session` and `file` —
  render the transcript panel or a Monaco editor. dockview provides tab groups,
  4-way splitting, drag-between-panes, and serializable layouts; it is themed
  through our CSS variables.
- **Editor = Monaco** (`@monaco-editor/react`), with Vite worker configuration.
  Language inferred from file extension; Monaco light/dark synced to the app
  theme mode. Explicit save (⌘/Ctrl+S) writes via `FileSystem.writeFile`; tabs
  show a dirty indicator; closing a dirty tab prompts to confirm. Binary or
  oversized files show a "can't preview" placeholder rather than loading.
- **One session at a time (v1).** At most one `session` tab is live; opening a
  different session replaces it (detaching the previous). File tabs are
  independent of the session tab and persist across session switches as long as
  they remain under a valid cwd.
- **Default layout = B.** On opening a session the dock shows the `session` tab
  filling the area, the file tree on the left; opening files adds `file` tabs;
  the user splits/drags to reach other arrangements. Layout is serialized to
  settings and restored on next launch (a persisted `session` tab whose session
  no longer exists is dropped; `file` tabs reload from disk; a `file` tab whose
  path no longer exists shows a not-found placeholder).

## Architecture

The current flat `App` (ConnectionBar + SessionSidebar + Transcript + Input) is
restructured into a **workspace shell**. New seams, each focused and
independently testable:

```
packages/client/src/
  fs/
    types.ts        # FileSystem interface, DirEntry, FsError types
    local.ts        # localFs — Tauri plugin-fs implementation
    sandbox.ts      # path validation (resolve + assert under cwd)   [pure]
    index.ts        # createFileSystem(session, localMachineId) factory
  workspace/
    store.ts        # workspaces slice: { id, name, sessionIds[] } + setters [+ persistence]
    store.test.ts
  dock/
    panels.ts       # dockview panel-type registry (session | file)
    controller.ts   # openSessionTab/openFileTab/focus/close, one-session rule, layout (de)serialize
    controller.test.ts
  components/
    AppShell.tsx        # ConnectionBar + WorkspaceSidebar + DockArea
    WorkspaceSidebar.tsx# workspaces -> sessions tree + FileTree
    FileTree.tsx        # recursive, lazy-loading tree over FileSystem
    SessionPanel.tsx    # transcript + input + permission (lifted from App)
    EditorPanel.tsx     # Monaco bound to a file path; dirty + save
    DockArea.tsx        # dockview host; wires panels to the controller
```

`App.tsx` becomes a thin mount of `AppShell`. The existing `engine/`, `store/`
(session/transcript), `theme/`, and `react/context` seams are unchanged; the
new stores are additional slices/containers consumed via the same context.

### FileSystem seam

```ts
export interface DirEntry { name: string; path: string; isDir: boolean }

export interface FileSystem {
  readDir(path: string): Promise<DirEntry[]>;          // immediate children only (lazy)
  readFile(path: string): Promise<string>;             // utf-8 text
  writeFile(path: string, contents: string): Promise<void>;
  stat(path: string): Promise<{ size: number; isDir: boolean }>;
}
```

- `sandbox.ts` exposes `assertUnderRoot(root, path): string` — normalizes and
  rejects paths escaping `root` (the session `cwd`). Every `FileSystem` call
  routes through it. Pure and unit-tested.
- `local.ts` wraps `@tauri-apps/plugin-fs` (`readDir`, `readTextFile`,
  `writeTextFile`, `stat`) and `@tauri-apps/api/path` (`join`), guarded by
  `isTauri()` (reuse the existing helper); non-Tauri/browser calls reject so the
  tree/editor degrade gracefully.
- `index.ts` `createFileSystem(session, localMachineId)`: returns `localFs` when
  the session is local (v1: always), else throws a `RemoteUnsupported` marker the
  UI renders as "remote file access coming soon".

### Workspaces

A GUI-local store slice, persisted to localStorage under the existing settings
key family. Shape: `{ workspaces: Workspace[], activeWorkspaceId }` with
`Workspace = { id, name, sessionIds: string[] }`, and actions
`createWorkspace`, `renameWorkspace`, `deleteWorkspace`, `assignSession`,
`unassignSession`, `setActiveWorkspace`. Sessions not in any workspace appear
under an implicit "Ungrouped" group in the sidebar. Persistence mirrors the
theme slice (`loadSettings`/`saveSettings`).

### Dock / tab model

- `panels.ts` registers two dockview panel components keyed by name:
  `"session"` (renders `SessionPanel` for a `sessionId` param) and `"file"`
  (renders `EditorPanel` for a `{ sessionId, path }` param).
- `controller.ts` wraps the dockview API:
  - `openSession(sessionId)` — if a `session` panel exists, replace its
    `sessionId` (detach old, attach new) enforcing one-session-at-a-time; else
    add it; focus it.
  - `openFile(sessionId, path)` — focus the existing `file` panel for that path,
    else add one.
  - `closeTab(id)` — dirty `file` tabs confirm first.
  - `serialize()/restore()` — dockview `toJSON`/`fromJSON` persisted to settings;
    on restore, drop invalid session panels and reload file panels.

## Data flow

```
connect:     (unchanged) session.list -> sidebar groups sessions by workspace
open session: sidebar click -> controller.openSession(id) -> session.attach
              -> active session set -> FileTree.readDir(session.cwd)
open file:    tree click -> controller.openFile(sessionId, path)
              -> EditorPanel readFile -> Monaco
edit/save:    Monaco change -> tab dirty; Ctrl/Cmd+S -> writeFile -> clear dirty
split/move:   dockview (4-way split, drag between panes) -> layout serialized
relaunch:     restore() rebuilds layout; session panel re-attaches; file panels reload
```

## Error handling & security

- **Read/write errors** (denied, not found): rendered inline in the tree (entry
  marked) or the editor panel (message), never fatal. Save failure keeps the tab
  dirty and shows the error.
- **Binary / oversized files:** `stat` gates loading; over a size threshold or
  on non-UTF-8 detection, the panel shows a "can't preview this file"
  placeholder.
- **Tauri capability:** v1 broadens the `plugin-fs` scope beyond `$APPCONFIG`
  (which today only covers themes) to cover session `cwd`s — `$HOME/**` (and any
  additional roots a cwd may fall under). This is acceptable for a local dev
  tool; defense-in-depth is the app-layer `sandbox.ts` restricting every access
  to the active session's `cwd`. The future protocol impl enforces sandboxing
  server-side, so the broad local capability does not set the multi-machine
  security model.
- **Remote sessions (v1):** `createFileSystem` returns the `RemoteUnsupported`
  marker; the tree/editor show "remote file access coming soon".

## Testing

Headless-first, mirroring the engine/store discipline:

- **`sandbox.ts`** — accepts paths under root, rejects `..`/absolute escapes.
- **`fs` via a fake `FileSystem`** — `FileTree` lazy-expands (calls `readDir` on
  expand), `EditorPanel` loads/saves through the interface.
- **`workspace/store.ts`** — create/rename/delete/assign/unassign + persistence
  across instances.
- **`dock/controller.ts`** — open/focus/close, one-session-at-a-time replacement,
  serialize/restore (drops invalid session panel, reloads file panels) against a
  faked dockview API.
- **`FileTree`** — renders entries, expand triggers `readDir`, error entry shown.
- **`EditorPanel`** — dirty on change, ⌘/Ctrl+S calls `writeFile`, dirty-close
  confirm, oversized/binary placeholder.
- **`SessionPanel`** — the existing transcript/permission/input assertions,
  moved from `App.test`.
- **Manual** (`pnpm dev:gui`): open a session, browse the cwd tree, open / edit /
  save a file, split panes in all four directions, drag a tab between panes,
  relaunch and confirm layout restores. Reported with observations; no UI
  success claimed without running.

## Phasing (separate implementation plans)

This feature is large; it is built as **three independently-testable phases**,
each its own plan:

1. **Plan 1 — FileSystem seam + file tree + Monaco file tabs (no splits yet).**
   `fs/` (interface, sandbox, localFs, factory), the Tauri capability widening,
   `FileTree`, `EditorPanel` (Monaco + dirty/save), and a minimal host that shows
   the active session's tree and opens files as plain tabs (a simple tab strip,
   not dockview). Delivers view/edit/save end to end.
2. **Plan 2 — dockview unified tabs + sessions-as-tabs + splits.** Introduce
   dockview, lift the transcript into `SessionPanel`, register `session`/`file`
   panel types, the dock `controller` (one-session rule, 4-way split, drag,
   layout serialize/restore), and replace Plan 1's tab strip. Delivers the
   splittable unified-tab experience with default layout B.
3. **Plan 3 — workspaces grouping.** The `workspace/` slice + persistence and the
   `WorkspaceSidebar` grouping of sessions by workspace (create/rename/assign),
   plus the implicit "Ungrouped" group.

Each plan leaves the app working and tested. Plans 2 and 3 depend on Plan 1;
Plan 3 depends on Plan 2's sidebar structure.

## Deferred / out of scope (v1)

- **Filesystem-over-protocol** for remote sessions (Phase 5) — interface and
  factory exist; implementation and the secure/fast wire protocol are deferred.
- **Multiple simultaneous sessions** — one session tab at a time in v1.
- **Daemon-owned / shared workspaces** — GUI-local only until multi-human
  (Phase 3).
- **File create / rename / delete / move** in the tree (view + open + edit +
  save only); a file watcher for external changes; search-in-files; git
  decorations. All later increments.
