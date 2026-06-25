# Path Selection Dialog — Design

**Date:** 2026-06-25
**Status:** Draft (awaiting review)
**Scope:** Add a reusable, daemon-backed path picker to the desktop GUI, wired into the
"Add Project" flow, working for both the local machine and remote machines over relay.

## Problem

The GUI's "Add Project" form (`packages/client/src/components/WorkspaceSidebar.tsx`,
`AddProjectRow`) only offers a free-text `<input placeholder="/absolute/path">`. There is
no way to browse and select a directory, on the local machine or on a remote one. A user
must know and hand-type an absolute path — error-prone, and on Windows the drive-letter
roots (`C:\`, `E:\`, …) aren't discoverable.

The daemon exposes **no filesystem-browsing** commands today. The client has a `FileSystem`
abstraction (`packages/client/src/fs/types.ts`) whose remote implementation is an explicit
`RemoteUnsupportedError` placeholder ("remote file access not supported yet") — this feature
was anticipated.

## Goals

- A **general** `PathPicker` dialog component, not specific to Add Project, selectable
  between `directory` / `file` / `both` via a prop. Add Project uses `directory`.
- Browse the filesystem of **any machine** the client is connected to — local *and* remote
  — through one unified code path (the daemon), per the decision in clarification.
- Keep the existing free-text path input as a fast path / fallback; add a **Browse…**
  button that opens the picker and fills the field.
- Discoverable roots: home directory plus drive letters (Windows) or `/` (POSIX).
- Graceful errors (permission denied, missing path, machine offline / no response).

## Non-goals

- Native OS file dialog (`@tauri-apps/plugin-dialog`). A custom in-app dialog is required so
  local and remote share one UI.
- File content preview, creating directories, multi-select, rename/delete.
- Pagination UI for very large directories (entries are capped with a logged truncation
  flag; a real pager is future work).
- Any new role / ACL model. Browsing is gated **identically to `project.add`**: a client
  that may add a project on a machine may browse that machine. This is strictly less power
  than `session.spawn` (which already grants code execution there).
- The client's existing Tauri `FileSystem` (`fs/local.ts`, used for in-session file viewing)
  is **not** touched or reused; the picker is daemon-backed.

## Key architectural facts (current code)

- **Transport is fire-and-forget with event-type correlation** — commands return nothing;
  the daemon emits typed result events that the client matches by `type`. There is no
  request/response RPC. Correlation tokens already exist elsewhere (`permission.decision`'s
  `requestId`, `session.input`'s `clientMsgId`).
- Commands are a Zod discriminated union `ClientCommand` (`packages/protocol/src/commands.ts`);
  events are `DaemonEvent` (`packages/protocol/src/events.ts`).
- The daemon splits command handling: `SessionManager` (`packages/daemon/src/manager.ts`)
  handles session/turn/role/permission; `ProjectManager`
  (`packages/daemon/src/projects/project-manager.ts`) handles `project.*` / `worktree.*`.
  They are composed by `compositeHost` in `packages/cli/src/daemon.ts`.
- **Relay-routing gap (must fix):** the local WebSocket transport receives
  `compositeHost(host, projectManager)`, but the **`RelayForwarder` is wired to the bare
  `SessionManager.handle`** (`packages/cli/src/daemon.ts:99`). `SessionManager.handle` has
  no `project.*` / `worktree.*` cases, so those commands are **silently dropped over relay**
  — adding or listing a project on a *remote* machine currently no-ops. New `fs.*` commands
  ride the same routing. This is fixed as part of this work (see §4).
- `MultiMachineTransport.send` (`packages/transport/src/multi-machine.ts`) routes
  per-`machineId` for `session.spawn` / `project.add`; other VCS commands are broadcast to
  all machine clients. It needs explicit cases for the new `fs.*` commands.
- The GUI uses inline conditionally-rendered dialogs (`ShareDialog`, `SpawnFlow`), Tailwind
  styling, a Zustand store, and a `Controller` of `engine.send(...)` calls.

## Design

### 1. Protocol — new messages (`@cadre/protocol`)

Reuse the existing `RequestId` primitive for correlation.

Commands (added to the `ClientCommand` union):

```ts
export const FsListDirCmd = z.object({
  type: z.literal("fs.listDir"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
});

export const FsRootsCmd = z.object({
  type: z.literal("fs.roots"),
  machineId: MachineId,
  requestId: RequestId,
});
```

Shared entry shapes + result events (added to the `DaemonEvent` union):

```ts
export const FsEntry = z.object({ name: z.string(), path: z.string(), isDir: z.boolean() });
export const FsRoot  = z.object({ name: z.string(), path: z.string() });

export const FsListDirResult = z.object({
  type: z.literal("fs.listDir.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),                 // resolved absolute path that was listed
  parent: z.string().nullable(),    // null at a filesystem root
  entries: z.array(FsEntry),
  truncated: z.boolean().optional(),
  error: z.string().optional(),
});

export const FsRootsResult = z.object({
  type: z.literal("fs.roots.result"),
  requestId: RequestId,
  machineId: MachineId,
  home: z.string(),
  roots: z.array(FsRoot),           // drives on Windows; [{name:"/",path:"/"}] on POSIX
  separator: z.string(),            // path.sep — lets the client render breadcrumbs
  error: z.string().optional(),
});
```

On error, `error` is set and `entries`/`roots` are empty; the daemon never throws across the
boundary.

### 2. Daemon — `FsManager` (`packages/daemon/src`)

A new class mirroring `ProjectManager`'s shape (`handle(command, ctx)`, `onEvent`),
**replying via `ctx.reply`** (per-requester, not broadcast). Exported from
`packages/daemon/src/index.ts`.

- `fs.listDir`:
  - Normalize/resolve the requested `path`.
  - `await fs.promises.readdir(path, { withFileTypes: true })`.
  - For each entry, `isDir = dirent.isDirectory()`; for symlinks, `stat` to resolve whether
    the target is a directory (so symlinked dirs are navigable). Symlink resolution failures
    fall back to `isDir = false`.
  - Sort directories first, then by name (`localeCompare`), matching `fs/local.ts`.
  - Each entry's `path` is the absolute join of the dir and the entry name (the client never
    constructs paths — it navigates by clicking `entry.path` and "up" via `parent`).
  - `parent = dirname(path)`, or `null` when `dirname(path) === path` (a root).
  - Cap at `MAX_ENTRIES` (≈2000); set `truncated: true` and `log()` when exceeded.
  - `ENOENT` / `EACCES` / `ENOTDIR` → `error` string; reply with empty `entries`.
- `fs.roots`:
  - `home = os.homedir()`.
  - `separator = path.sep`.
  - Roots: on `win32`, enumerate `A:`–`Z:` and keep those where `fs.access(\`${letter}:\\\`)`
    succeeds, as `{ name: "C:", path: "C:\\" }`. On POSIX, `[{ name: "/", path: "/" }]`.

`FsManager` takes injectable `fs`/`os`/`path`-like deps (or thin wrappers) so unit tests can
run against a temp directory and stub roots deterministically.

### 3. Daemon wiring — composite + relay (`packages/cli`)

- Add `FsManager` to `createSessionHostHandle` (`host.ts`) and to the `SessionHostHandle`.
- Extend `compositeHost` (`daemon.ts`) to route `fs.*` commands to `FsManager`
  (`FS_COMMAND_TYPES` + `isFsCommand`), alongside the existing VCS routing, and to merge its
  `onEvent`.
- **Fix the relay path:** build the composite host once and pass its `handle` (and merged
  `onEvent`) to the `RelayForwarder`, instead of the bare `SessionManager.handle`. This makes
  `project.*`, `worktree.*`, and `fs.*` all reachable over relay. The relay-specific methods
  (`listSessions`, `listLocalPresence`, `emitExternalPresence`, `setDefaultRole`) remain bound
  to the `SessionManager`.

### 4. Transport — multi-machine routing (`@cadre/transport`)

`MultiMachineTransport.send` gets explicit cases for `fs.listDir` and `fs.roots` that route
to `this.clients.get(command.machineId)` (exactly like `project.add`). Result events flow
back through the existing `forward()` to all handlers; `machineId` + `requestId` in the
payload provide correlation. (`forward()` already passes non-session events through
untouched.)

### 5. Client — controller correlator (`@cadre/client`)

The `Controller` gains two Promise-returning methods:

```ts
browseRoots(machineId: string): Promise<FsRootsResultMsg>;
browseDir(machineId: string, path: string): Promise<FsListDirResultMsg>;
```

Implementation: a `Map<requestId, { resolve, reject, timer }>`. Each call generates a
`requestId` (a monotonic counter, e.g. `fs-${++n}`), sends the command, and registers the
pending entry. The existing `engine.onEvent` subscription resolves the matching pending entry
when an `fs.*.result` arrives (and clears its timeout). A timeout (~10 s) rejects with a clear
message so the dialog can surface "machine not responding". Pending entries are rejected on
disconnect.

### 6. Client — `PathPicker` component (`@cadre/client`)

`PathPicker({ machineId, select, initialPath?, onSelect, onCancel })` where
`select: "directory" | "file" | "both"`. Follows the `ShareDialog` pattern (conditional
render, same Tailwind idioms).

State: `cwd`, `parent`, `entries`, `roots`, `home`, `separator`, `selected`, `loading`,
`error`, `showHidden`.

Behaviour:
- On open: `browseRoots(machineId)`, then `browseDir(machineId, initialPath ?? home)`.
- Breadcrumb of the current path; segments are clickable to navigate up to that ancestor.
- A roots/drives selector (relevant on Windows) to jump between drive roots.
- Entry list: directories are navigable (click to descend). Files are shown greyed and
  unselectable in `directory` mode; selectable in `file`/`both` mode. Directories are
  selectable as the result in `directory`/`both` mode.
- "Up" affordance (disabled at a root, i.e. `parent === null`).
- Dotfiles hidden by default with a "show hidden" toggle.
- A current-selection path field, plus **Select** (returns the chosen absolute path via
  `onSelect`) and **Cancel** (`onCancel`).
- `error` is rendered inline; navigation stays on the previous directory on error.

### 7. Client — Add Project integration (`@cadre/client`)

In `AddProjectRow`: keep the machine `<select>` and the free-text path `<input>`. Add a
**Browse…** button that opens `PathPicker` for the currently-selected `machineId` in
`directory` mode. `onSelect(path)` sets the input value. **Add** is unchanged
(`controller.addProject(machineId, path)`).

## Data flow

```
PathPicker → controller.browseDir(machineId, path)
  → engine.send({ type:"fs.listDir", machineId, path, requestId })
  → [direct] compositeHost → FsManager      OR  [relay] RelayForwarder → composite → FsManager
  → ctx.reply({ type:"fs.listDir.result", requestId, machineId, path, parent, entries })
  → engine.onEvent → controller resolves pending[requestId] → PathPicker renders entries
```

## Error handling

| Condition | Behaviour |
|---|---|
| Path missing / not a dir | `error` set; dialog shows message, stays on previous dir |
| Permission denied | `error` set (`EACCES`); same |
| Directory too large | `entries` capped, `truncated: true`, daemon `log()`s the drop |
| Machine offline / no reply | client correlator times out (~10 s) → reject → inline error |
| Disconnect mid-request | pending promises rejected |
| Symlink resolution fails | entry treated as a file (`isDir: false`) |

## Testing

- **Protocol:** Zod parse/round-trip for the four new messages (valid + rejects unknown).
- **Daemon (`FsManager`):** unit tests over a temp dir — lists + sorts entries, dirs-first,
  `parent` null at root, `ENOENT`/`EACCES` → `error`, `fs.roots` (stubbed roots), truncation
  flag. (TDD: tests first.)
- **CLI:** routing regression test — `fs.listDir` **and** `project.add` reach their managers
  through `compositeHost`, and through the relay-forwarder `handle` (proving the relay gap is
  closed).
- **Transport:** `MultiMachineTransport` routes `fs.listDir`/`fs.roots` to the client for the
  named `machineId` and not to others.
- **Client:** controller correlator resolves on matching result, rejects on timeout, rejects
  pending on disconnect; `PathPicker` component test (navigate, select, error render, mode
  filtering); a GUI **scenario** with a fake-FS responder (auto-replies to `fs.*` from an
  in-memory tree) for `screenshots` + Playwright `test:e2e`.

## Files (anticipated)

- `packages/protocol/src/commands.ts`, `events.ts` — new messages + union members.
- `packages/daemon/src/fs/fs-manager.ts` (+ `fs-manager.test.ts`); export in `index.ts`.
- `packages/cli/src/host.ts`, `daemon.ts` — wire `FsManager`, composite `fs.*`, relay fix.
- `packages/transport/src/multi-machine.ts` (+ routing test).
- `packages/client/src/store/controller.ts` — `browseRoots`/`browseDir` + correlator.
- `packages/client/src/components/PathPicker.tsx` (+ test).
- `packages/client/src/components/WorkspaceSidebar.tsx` — Browse… button.
- `packages/client/src/scenarios/registry.tsx` (+ fake-FS responder) — GUI scenario.

## Open questions / risks

- **"local" machineId in relay-fanout mode:** the picker uses the same `machineId` routing as
  `project.add`. In direct-connect mode (the common Tauri case) `"local"` reaches the local
  daemon and browsing works. In relay-fanout mode `"local"` is not a connected client — same
  pre-existing ambiguity as `project.add` with `"local"`; not resolved here.
- **Large/slow network dirs over relay** add latency; mitigated by the entry cap and the
  client-side timeout. A pager is deferred.
