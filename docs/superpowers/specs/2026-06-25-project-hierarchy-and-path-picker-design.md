# Project Hierarchy Redesign + General Path Picker — Design

**Date:** 2026-06-25
**Status:** Draft (awaiting review)
**Supersedes:** the narrower `2026-06-25-path-selection-dialog-design.md` (the request grew
during brainstorming from "a path picker" into a full organizational redesign).

## How we got here

The trigger was: *the GUI "Add Project" form can't select a path*. Clarification revealed a
much larger intended model:

- A **project** should be **abstract** — ideally one codebase — and is **created with a name
  only** (no path).
- Path selection belongs to **"add a daemon to a project"**: binding a `(machine, path)` to
  the project. The same machine may be bound more than once (two clones / different paths);
  unrelated folders are permitted (not recommended).
- The intended **hierarchy**: **User** owns **daemons (machines)** directly; **Workspaces**
  group **Projects**; a Project is a child of exactly one Workspace and is never shared across
  workspaces; **Worktrees/Sessions** are children of a Project, and **each session binds to a
  daemon**. There is a user-level **"ungrouped sessions"** bucket.
- The organization (workspaces / projects / daemon-bindings) is **relay-synced per user**
  (consistent across the user's devices).
- **Deferred (flagged future):** per-session / ungrouped-session **sharing**, and **re-binding
  a session to a different daemon**.

## Target model

```
User (relay account: publicKey, displayName)
├── Daemons / Machines            ── user-owned; paired via `cadre pair`; advertise capabilities  (EXISTING)
│
├── Workspace            (NEW, relay-synced, per user)
│   └── Project          (NEW, relay-synced; child of exactly one workspace; name only)
│       └── DaemonBinding(NEW, relay-synced; (machineId, path) → a daemon-side project.add)
│           └── Worktrees / Sessions   ── from the daemon; each session bound to that daemon  (EXISTING)
│
└── Ungrouped sessions   ── sessions not covered by any binding; each has a path; sharing = FUTURE
```

**Key correlation:** a `DaemonBinding` records the daemon-side `ProjectInfo.projectId`
(`daemonProjectId`) returned by `project.add`. Worktrees/sessions render under a binding by
matching `(machineId, daemonProjectId)` against the daemon's `WorktreeInfo` / `SessionSummary`.

**Storage split:**
- The **organization** (Workspace / Project / DaemonBinding) is **relay state**, owned by the
  user — analogous to the existing machine `Share` data (Prisma + Fastify CRUD + socket push).
- The **daemon-side project registration** (`ProjectInfo`, worktrees) stays per-machine in the
  daemon, exactly as today. A binding is a relay-side pointer to one such registration.
- The client holds both: a relay-synced org tree and the daemon-sourced project/session maps,
  joined at render time.

## Architectural facts the design builds on (current code)

- **Daemon protocol** (client↔daemon) is fire-and-forget with event-type correlation; tokens
  like `permission.decision.requestId` already exist. `project.add` → `project.lifecycle`.
- **Relay** is Fastify + Prisma(Postgres) + JWT bearer (Ed25519 challenge/response). REST CRUD
  guarded by `readBearerPrincipal`; live push via socket.io rooms (`user:{userId}`,
  `machine:{id}`, …) with an optional Redis adapter for multi-node. The machine `Share`
  endpoints (`POST/GET /machines/:id/shares` in `packages/relay/src/app.ts`, `upsertShare` in
  `store-prisma.ts`) are the template to copy.
- **Relay-routing gap (must fix):** the local WebSocket transport routes `project.*`/`worktree.*`
  to `ProjectManager` via `compositeHost` (`packages/cli/src/daemon.ts`), but the
  `RelayForwarder` is wired to **bare `SessionManager.handle`** (`daemon.ts:99`), which has no
  such cases — so VCS commands are **silently dropped over relay**, i.e. adding/listing a
  project on a *remote* machine currently no-ops. New `fs.*` commands ride the same routing.
- **No daemon filesystem browsing** exists. The client has a `FileSystem` interface
  (`packages/client/src/fs/types.ts`) whose remote impl is a `RemoteUnsupportedError`
  placeholder — this work was anticipated.
- **Client org today:** a localStorage `Workspace { id, name, projectRefs:{machineId,projectId}[] }`
  (`store.ts`) — created with a name, no path. The new relay-synced model replaces it (with a
  one-time migration).

---

## Component design

### 1. PathPicker + filesystem protocol (FOUNDATION — Phase 1)

A general, daemon-backed directory/file picker. Local and remote both go through the daemon
(one code path, per decision). The component is source-agnostic; the daemon does the I/O.

**Protocol (`@cadre/protocol`)** — reuse the `RequestId` primitive:

```ts
// commands (added to ClientCommand union)
FsListDirCmd = { type:"fs.listDir", machineId, path, requestId }
FsRootsCmd   = { type:"fs.roots",   machineId, requestId }
// events (added to DaemonEvent union)
FsEntry          = { name, path, isDir }
FsRoot           = { name, path }
FsListDirResult  = { type:"fs.listDir.result", requestId, machineId, path, parent: string|null,
                     entries: FsEntry[], truncated?: boolean, error?: string }
FsRootsResult    = { type:"fs.roots.result",   requestId, machineId, home, roots: FsRoot[],
                     separator, error?: string }
```

Also add an **optional** `requestId` to `ProjectAddCmd` and echo it on `ProjectLifecycle`
(`change:"added"`) so the client can correlate a `project.add` it issued with the resulting
`ProjectInfo` (needed by the "add daemon to project" flow, §3). Optional → backward compatible.

**Daemon `FsManager` (`packages/daemon/src/fs/fs-manager.ts`)** — mirrors `ProjectManager`'s
shape, replies via `ctx.reply` (per-requester):
- `fs.listDir`: `readdir(withFileTypes)`, resolve symlinked dirs via `stat`, sort dirs-first
  then name, each entry carries an absolute `path`, `parent = dirname(path)` or `null` at a
  root, cap at ~2000 entries (`truncated` + `log`), `ENOENT`/`EACCES`/`ENOTDIR` → `error`
  (never throw across the boundary).
- `fs.roots`: `home = os.homedir()`, `separator = path.sep`; roots = probed Windows drives
  (`A:`–`Z:` via `fs.access`) or `[{name:"/",path:"/"}]` on POSIX.
- I/O deps injectable for deterministic unit tests.

**Daemon wiring (`packages/cli`)**:
- Add `FsManager` to `createSessionHostHandle` and extend `compositeHost` to route `fs.*`.
- **Fix the relay path:** pass the composite host's `handle` **and merged `onEvent`** to the
  `RelayForwarder` (instead of bare `SessionManager.handle`), so `project.*`, `worktree.*`,
  and `fs.*` all reach their managers over relay. Relay-specific methods (`listSessions`,
  `listLocalPresence`, `emitExternalPresence`, `setDefaultRole`) stay bound to `SessionManager`.

**Transport (`@cadre/transport`)**: `MultiMachineTransport.send` gains explicit cases routing
`fs.listDir`/`fs.roots` to `clients.get(command.machineId)` (like `project.add`). Results flow
back through the existing `forward()`; `machineId`+`requestId` correlate.

**Client correlator (`packages/client/src/store/controller.ts`)**: a
`Map<requestId,{resolve,reject,timer}>` resolved by the existing `engine.onEvent` subscription;
exposes `browseRoots(machineId)`, `browseDir(machineId,path)`, and `addDaemonProject(machineId,
path)` (sends `project.add` with a `requestId` and resolves the matching `project.lifecycle`).
~10s timeout rejects; pending entries reject on disconnect.

**Client `PathPicker` component (`packages/client/src/components/PathPicker.tsx`)** — follows
the `ShareDialog` pattern/styling. Props `{ machineId, select:"directory"|"file"|"both",
initialPath?, onSelect, onCancel }`. State: `cwd, parent, entries, roots, home, separator,
selected, loading, error, showHidden`. Behaviour: load roots then `initialPath ?? home`;
clickable breadcrumb; drive/roots selector (Windows); dirs navigable; files greyed/unselectable
in `directory` mode; "up" disabled at a root; dotfiles hidden with a toggle; current-path
field; **Select**/**Cancel**; inline errors keep the previous directory.

### 2. Relay-synced organization (Phase 2)

**Prisma models (`packages/relay/prisma/schema.prisma`)** + migration:

```prisma
model Workspace {
  id          String   @id @default(cuid())
  ownerUserId String
  owner       User     @relation(fields: [ownerUserId], references: [id])
  name        String
  position    Int      @default(0)
  createdAt   DateTime @default(now())
  projects    Project[]
  @@index([ownerUserId])
}
model Project {
  id          String   @id @default(cuid())
  workspaceId String
  workspace   Workspace @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  name        String
  position    Int      @default(0)
  createdAt   DateTime @default(now())
  daemons     DaemonBinding[]
  @@index([workspaceId])
}
model DaemonBinding {
  id              String   @id @default(cuid())
  projectId       String
  project         Project  @relation(fields: [projectId], references: [id], onDelete: Cascade)
  machineId       String
  path            String              // normalized (daemon-detected) path, for display
  daemonProjectId String?             // daemon-side ProjectInfo.projectId, set after project.add
  createdAt       DateTime @default(now())
  @@index([projectId])
  @@index([machineId])
}
```
(Add `workspaces Workspace[]` to `User`.) Cascade deletes keep the tree consistent.

**Store methods (`store.ts` / `store-prisma.ts`)**: `getOrgTree(userId)`, `createWorkspace`,
`renameWorkspace`, `deleteWorkspace`, `createProject`, `renameProject`, `deleteProject`,
`createBinding`, `deleteBinding` — all owner-scoped.

**Fastify endpoints (`packages/relay/src/app.ts`)**, all `readBearerPrincipal` + `kind==="user"`,
owner-scoped (the owning user is `principal.id`):
- `GET    /org` → the user's full tree `{ workspaces:[{…, projects:[{…, daemons:[…]}]}] }`.
- `POST   /workspaces` `{name}` ; `PATCH /workspaces/:id` `{name?,position?}` ; `DELETE /workspaces/:id`.
- `POST   /workspaces/:id/projects` `{name}` ; `PATCH /projects/:id` `{name?,position?}` ; `DELETE /projects/:id`.
- `POST   /projects/:id/daemons` `{machineId, path, daemonProjectId}` ; `DELETE /daemons/:id`.
- Binding creation requires the user to own **or have a share on** `machineId` (same check as
  room-join). Mutations emit a lightweight `org` event to the `user:{ownerUserId}` socket room
  (Redis-adapter aware) so the user's other devices refetch `GET /org`.

**Client relay API (`packages/client/src/relay/org.ts`)** — analog to `relay/shares.ts`:
`relayAuthenticate` → bearer fetch wrappers for the endpoints above.

### 3. Sidebar redesign + flows (Phase 3)

**Client org store slice (`store.ts`)**: replace the localStorage `workspaces` with a
relay-synced `org` tree (`workspaces/projects/bindings`), fetched on relay connect and on `org`
socket events. The daemon-sourced `projects: Map<projectId,ProjectInfo>`, `worktrees`,
`sessions` maps stay; rendering **joins** them to bindings by `(machineId, daemonProjectId)`.

**One-time migration:** on first relay connect where the relay org is empty but a localStorage
workspace exists, create relay Workspaces from them and, for each `projectRef`, a Project (named
from the daemon `ProjectInfo`) with one DaemonBinding (`daemonProjectId = projectId`,
`path = ProjectInfo.path`); then clear the local copy. Skipped if the daemon project isn't
currently known (left ungrouped).

**Sidebar (`WorkspaceSidebar.tsx`)** — new hierarchy:
- Workspace selector/tabs (+ "All workspaces" overview) and **New workspace** (name).
- **New project** (name only) within the active workspace.
- Per project row: **Add daemon** → dialog with machine `<select>` + **Browse…** (opens
  `PathPicker(machineId, "directory")`). On confirm: `controller.addDaemonProject(machineId,
  path)` → POST `/projects/:id/daemons` with the resolved `daemonProjectId`/path.
- Under each project, render its daemon bindings (machine badge + path), each expanding to that
  binding's worktrees/sessions (reuse the existing `ProjectBlock` rendering per binding).
- **Ungrouped** bucket: sessions whose `(machineId, projectId)` matches no binding (and sessions
  with no `projectId`).
- Delete affordances for workspace / project / binding (deleting a binding also issues
  `project.remove` on the daemon — see open questions).

**Spawn:** the existing `SpawnFlow` targets a daemon-side project/worktree; point it at the
binding's `daemonProjectId`. Sessions thereby bind to that binding's daemon. Minimal change.

`AddProjectRow` (the old machine+path inline form) is removed; its job splits into **New
project** (name) + **Add daemon** (picker).

---

## Representative data flows

**Add daemon to project**
```
"Add daemon" on Project P → dialog: machine select + PathPicker(machineId,"directory")
 → controller.addDaemonProject(machineId, path):
     engine.send({type:"project.add", machineId, path, requestId})
     await project.lifecycle{change:"added", requestId} → {projectId, path}  (normalized)
 → POST /projects/P/daemons {machineId, path, daemonProjectId: projectId}  (bearer)
 → relay stores DaemonBinding, emits "org" to user:{userId}
 → client refetches GET /org → sidebar shows the binding; worktrees/sessions join by
   (machineId, daemonProjectId)
```

**Browse** (local or remote, identical)
```
PathPicker → controller.browseDir(machineId, path)
 → {type:"fs.listDir", machineId, path, requestId}
 → [direct] compositeHost→FsManager  OR  [relay] RelayForwarder→composite→FsManager
 → ctx.reply({type:"fs.listDir.result", requestId, machineId, path, parent, entries})
 → engine.onEvent resolves pending[requestId] → render
```

**Org sync across devices**: mutation on device A → relay persists + emits `org` to
`user:{userId}` → device B refetches `GET /org`.

## Error handling

| Condition | Behaviour |
|---|---|
| Path missing / not a dir / EACCES | `fs.*.result.error` set; dialog shows message, stays on previous dir |
| Directory too large | entries capped, `truncated:true`, daemon `log()`s |
| Machine offline / no reply | client correlator times out (~10s) → reject → inline error |
| Disconnect mid-request | pending promises rejected |
| `project.add` fails | `addDaemonProject` rejects (correlated error); binding not created |
| Relay CRUD 401/4xx | surfaced inline; optimistic UI rolls back |
| Binding references unknown/offline daemon project | rendered as "daemon offline"; worktrees absent until reconnect |

## Testing

- **Protocol:** Zod round-trip for `fs.*` and the optional `project.add`/`project.lifecycle` `requestId`.
- **Daemon (`FsManager`):** temp-dir unit tests — listing/sort, `parent` null at root,
  `ENOENT`/`EACCES` → error, stubbed `fs.roots`, truncation. (TDD.)
- **CLI:** routing regression — `fs.listDir` **and** `project.add` reach their managers through
  `compositeHost` and through the relay-forwarder `handle` (proves the relay gap is closed).
- **Transport:** `MultiMachineTransport` routes `fs.*` to the named `machineId` only.
- **Relay:** store CRUD + endpoint tests (auth/ownership, cascade deletes, binding share-check,
  `org` event emission) against the existing test harness.
- **Client:** controller correlator (resolve/timeout/disconnect); `PathPicker` component test;
  org store reducer + migration test; a GUI **scenario** (fake-FS responder + seeded org) for
  `screenshots` + Playwright `test:e2e`.

## Phased implementation

1. **Phase 1 — Foundation (the original ask, independently shippable):** `fs.*` protocol +
   `FsManager` + multi-machine routing + **relay-routing fix** + `PathPicker` + controller
   browse/`addDaemonProject` + `project.add` correlation. Proven via tests + a GUI scenario.
2. **Phase 2 — Relay org:** Prisma models + migration + store + Fastify CRUD + `org` live push +
   client `relay/org.ts` + org store slice + sync-on-connect + localStorage migration.
3. **Phase 3 — Sidebar redesign + flows:** new hierarchy rendering, New workspace / New project /
   Add daemon (picker) / delete flows, Ungrouped bucket, spawn wired to bindings; remove the old
   `AddProjectRow`.

Each phase gets its own implementation plan (writing-plans), reviewed and built (Codex per repo
workflow) before the next.

## Out of scope / future (flagged)

- **Sharing** of sessions / the ungrouped bucket (per-session grants) — future.
- **Re-binding a session to a different daemon** — future.
- Drag-to-reorder workspaces/projects (schema has `position`, UI deferred); moving a project
  between workspaces; daemon↔daemon links.
- Native OS file dialog; file preview; mkdir/rename/delete in the picker; large-dir pagination UI.

## Open questions / risks

- **Deleting a daemon binding:** also `project.remove` on the daemon (avoids orphan daemon-side
  projects) vs. unbind-only. Proposed: also remove on the daemon; confirm.
- **`"local"` machineId in relay-fanout mode:** the picker uses the same `machineId` routing as
  `project.add`; `"local"` reaches the local daemon in direct-connect mode but isn't a connected
  client under relay-fanout. Pre-existing ambiguity; not resolved here.
- **Org consistency vs. daemon truth:** bindings can reference daemon projects that were removed
  out-of-band; the client tolerates "dangling" bindings (shown, no worktrees) and offers cleanup.
- **Relay org as new authoritative state** widens the relay's responsibility beyond
  signaling/registry/shares; migrations and multi-node (Redis) push must be handled (Phase 2).
