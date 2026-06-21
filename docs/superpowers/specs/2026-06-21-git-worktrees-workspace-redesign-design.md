# Universal VCS Worktrees & Workspace/Project GUI Redesign — Design

> Status: Draft · Date: 2026-06-21 · Component: `protocol` / `cadred` / `client` (DESIGN.md §4.1, §4.4) · Post-Phase-3R feature

## Purpose

Give CADRE a real **Workspace → Project → Worktree → Session** model and integrate
**version-control worktrees** as the isolation unit for agents — through a
**VCS-agnostic provider interface**, not git-specific code — then redesign the
desktop GUI around it.

Today the model is thin: a *workspace* is a GUI-only, localStorage-only bucket of
sessions (`{ id, name, sessionIds[] }`, see `2026-06-09-workspace-design.md`), a
*session* carries an opaque `cwd` string, and there is **no project, no VCS
awareness** anywhere in the engine (`packages/protocol`, `cadred`). Running two
agents against the same checkout means they fight over one working tree.

This feature introduces **daemon-owned Projects and Worktrees** (the daemon owns
the filesystem and VCS, so it owns these), makes spawning an agent on a
version-controlled project **auto-create an isolated worktree** by default while
keeping worktrees visible and manually manageable, surfaces **status + one-click
Merge/Discard** inline, and reorganizes the GUI into a Claude/Codex-desktop-style
**named-session** sidebar grouped by project. Crucially, all VCS behavior sits
behind a **`VcsProvider`** driver — **git** and **Perforce** ship in this build;
Jujutsu/Mercurial/Subversion slot in later with no changes above the interface.
Plain (non-VCS) directories are simply the `none` provider with every capability
off.

**Scope posture: local-first, machine-aware.** Project and Worktree are modeled as
machine-owned entities addressed by `machineId`, so remote operation works later,
but this iteration builds and polishes the **local machine** experience. Browsing
and creating projects/worktrees on *other* machines over the relay is a designed-for
follow-up (DESIGN.md §5 multi-machine).

## Locked decisions (from brainstorming, 2026-06-21)

1. **Hybrid worktrees.** Worktrees are real, visible, first-class objects. Spawning
   an agent on a VCS project auto-creates an isolated worktree by default; the user
   may also create worktrees by hand, and a worktree is **1-to-many** with sessions.
2. **Local-first, machine-aware.** Project/Worktree are `cadred`-owned, persisted
   per machine, addressed by `machineId`. Remote management over the relay is
   deferred (designed-for).
3. **Phased lifecycle.** Now: worktree **status** (ref, ahead/behind where the
   provider supports it, dirty, changed-file count) + one-click **Merge ▸ base**,
   **Discard**, thin **Open PR/Review**. Deferred: a rich in-app side-by-side
   **diff viewer** and conflict-resolution UI.
4. **VCS/plain split via capabilities.** A Project's provider advertises
   capabilities; git machinery (worktree lane, Merge/Discard, ahead/behind, file
   decorations) renders **iff** advertised. A plain directory is the `none` provider
   — no controls, sessions attach to the folder, exactly as today. No greyed-out
   controls, no empty placeholders.
5. **GUI spine = "A composite".** Left sidebar (Project → Worktree[recent] → named
   Sessions) · per-worktree file explorer with status decorations · session center
   whose header carries the session name + Merge/Discard. Sessions are **named
   conversations** (auto-titled from the first turn, editable), grouped by
   **project**, with worktrees **sorted by most-recent activity**.
6. **Universal VCS provider model.** All VCS operations go through one
   `VcsProvider` interface + `VcsRegistry`, mirroring the existing
   `AgentAdapter`/`AdapterRegistry` pattern (Claude/Codex behind one interface).
   **Implemented now: `git` + `perforce` + `none`.** Designed-for drop-ins:
   `jujutsu`, `mercurial`, `subversion`.

### Terminology

"Worktree" is CADRE's universal term for *an isolated working copy bound to a
ref/line of development*. Each provider maps it to its native concept (git
worktree · Perforce task-stream/client-workspace · jj workspace · hg share · svn
checkout). The UI shows the provider's native **`refKind`** label literally
("branch" for git, "stream" for Perforce) so it reads correctly to each VCS's users.

### Deferred / open (explicitly parked by the user)

- **Worktree storage location.** One `worktreeRoot` setting drives where new
  worktree/working-copy roots are created; recommended default is **centralized** at
  `~/.cadre/worktrees/<project>/<slug>/`. Sibling-of-repo and in-repo are
  alternatives; final default is **deferred** and overridable per machine/project.

## Relationship to prior specs

This **extends and partially supersedes** `2026-06-09-workspace-design.md`:

- *Workspace* is redefined from "a bucket of sessions" to **a client-side grouping
  of projects** (a personal view spanning machines). Still GUI-local for now;
  shared/daemon-owned workspaces remain a later multi-human concern.
- The **file tree gains status decorations** (deferred in that spec), fed by the
  daemon's provider, not computed client-side.
- The **one-session-tab-at-a-time** rule is relaxed: parallel agents are the point,
  so the dock may hold multiple `session` tabs.
- The `FileSystem` seam, `dockview` model, Monaco editor, and dock navigation
  (`2026-06-09-dock-file-placement-and-navigation-design.md`) are **reused as-is**.

Builds on Phases 3a–3e/3R (presence, roles, attribution, approvals, machine
sharing) and Phase 2 (human-started mirror sessions appear as read-only sessions in
the same tree).

## Model

```
Workspace            client-side grouping of projects (spans machines)   [GUI-local]
  └─ Project         a directory on a machine; vcs provider (git|perforce|…|none)  [cadred-owned]
       └─ Worktree   provider-isolated working copy on a ref (primary = the original checkout)  [cadred-owned]
            └─ Session   a running/known agent (Claude or Codex), or a Phase-2 mirror
```

- A `none` (plain) Project has no Worktree level; Sessions attach to the project dir.
- A VCS Project has a **primary** Worktree = the original checkout on its default ref
  (non-removable; "Merge ▸ base" targets it). Additional worktrees are CADRE-managed.
- A **Session** runs with `cwd` = its worktree (or plain-project) directory.

### The `VcsProvider` interface (the heart of universality)

```ts
interface VcsCapabilities {
  isolation: "worktree" | "workspace" | "checkout" | "clone" | "none";
  branches: boolean;       // named lines of development (git branch / p4 stream)
  aheadBehind: boolean;    // can compute divergence vs a base ref
  merge: boolean;
  fileStatus: boolean;     // per-file decorations
  stage: boolean;          // a staging area (git yes; p4 = pending changelist; many no)
  needsConnection: boolean;// server-backed (Perforce true; git false)
}

interface VcsProvider {
  kind: string;                                   // "git" | "perforce" | "none" | …
  capabilities: VcsCapabilities;
  refKind: string;                                // UI label: "branch" | "stream"
  detectRoot(path): { root: string; config?: unknown } | null;
  defaultRef(project): Promise<string>;
  health(project): Promise<"ok" | "unreachable" | "unauthenticated">;
  listWorktrees(project): Promise<WorktreeInfo[]>;
  addWorktree(project, ref, base, dest): Promise<WorktreeInfo>;
  removeWorktree(worktree, opts): Promise<void>;
  status(worktreePath): Promise<WorktreeStatus>;
  fileStatuses(worktreePath): Promise<FileEntry[]>;
  merge(worktree, intoRef): Promise<MergeResult>;
  currentRef(worktreePath): Promise<string>;
  watch(worktreePath, onChange): () => void;      // emits worktree.status (fs-watch or poll)
}
```

A `VcsRegistry` resolves a provider by `kind` (and `detectRoot` is tried across
registered providers when a project is added) — the same shape as `AdapterRegistry`
resolving Claude/Codex. Nothing in `cadred`/protocol/GUI above the interface
references a concrete VCS.

### On-disk reality

- **git** (local): the repo root is the primary worktree; CADRE-managed worktrees
  live under `worktreeRoot` and share the repo's one `.git`.
- **perforce** (server): a Project is a client-workspace root bound to a
  `P4PORT/P4USER/client/stream`; a "worktree" is a **task stream + a new stream
  workspace** (or a separate client) whose root lives under `worktreeRoot` and is
  **synced from the server** — heavier than a git worktree, same lifecycle.
- **none**: the folder itself; nothing added.

```
~/.cadre/
  config.toml                  daemon config (relay url, identity keypair)   [existing]
  state.db                     NEW: Project / Worktree registry (+ provider config, session name/links)
  worktrees/<project>/<slug>/  NEW: worktree (git) / synced workspace (p4) roots — default worktreeRoot
```

## `@cadre/protocol` additions

VCS-neutral entity schemas (Zod, with `decode*` coverage):

```ts
VcsDescriptor = {
  kind: string,                 // "git" | "perforce" | "none" | …
  capabilities: VcsCapabilities,
  refKind: string,              // "branch" | "stream"
  config?: unknown,             // provider-defined; e.g. p4 { port, user, client, stream }
}

ProjectInfo = {
  projectId, machineId, name,
  path: string,                 // absolute, on the owning machine
  vcs: VcsDescriptor,
  defaultRef?: string,          // branch/stream
  health: "ok" | "unreachable" | "unauthenticated",   // always "ok" for local git
}

WorktreeStatus = {
  state: "clean" | "dirty" | "conflict",
  changedFiles: number,         // universal: modified/open count for the badge
  ahead?: number, behind?: number,  // present only when capabilities.aheadBehind
  summary?: string,             // provider-supplied human label (e.g. p4 "2 shelved, needs sync")
}

WorktreeInfo = {
  worktreeId, projectId,
  ref: string,                  // branch (git) / stream (p4)
  path: string,                 // cwd of sessions in this worktree
  isPrimary: boolean,
  status: WorktreeStatus,
  lastActivityAt: Timestamp,    // drives the sidebar "recent" sort
}

FileEntryStatus = "modified" | "added" | "untracked" | "deleted" | "renamed" | "conflicted" | "clean"
```

`SessionSummary` gains three additive fields:

```ts
SessionSummary += { name: string, projectId?: ProjectId, worktreeId?: WorktreeId }
```

New **commands** (added to `ClientCommandMsg`) — all provider-dispatched:

```ts
{ type: "project.list" }
{ type: "project.add", machineId, path }                 // registry tries detectRoot across providers
{ type: "project.remove", projectId }                    // unregister; never deletes files
{ type: "project.reconnect", projectId }                 // re-run health (p4 login / server retry)
{ type: "worktree.list", projectId }
{ type: "worktree.create", projectId, ref, base? }
{ type: "worktree.remove", worktreeId, deleteRef? }
{ type: "worktree.merge", worktreeId, into? }            // default = project.defaultRef
{ type: "worktree.openReview", worktreeId }              // thin: push/shelve + return a review/compare URL
{ type: "session.rename", sessionId, name }
```

`session.spawn` extended with a target intent (legacy `{ cwd }` still valid):

```ts
SessionSpawn += {
  target?:
    | { kind: "worktree.new", projectId, ref?, base? }    // hybrid default for VCS projects
    | { kind: "worktree.existing", worktreeId }
    | { kind: "project", projectId }                      // plain project / primary worktree
}
```

New **events** (added to `DaemonEventMsg`) — plaintext routing metadata (like
`session.lifecycle`/`presence`; never session content — DESIGN.md §8, Phase 0b):

```ts
{ type: "project.list.result", projects: ProjectInfo[] }
{ type: "project.lifecycle", change: "added" | "removed" | "health", project: ProjectInfo }
{ type: "worktree.list.result", projectId, worktrees: WorktreeInfo[] }
{ type: "worktree.lifecycle", change: "created" | "removed" | "merged", worktree: WorktreeInfo }
{ type: "worktree.status", worktreeId, status: WorktreeStatus, files?: { path, status: FileEntryStatus }[] }
```

## `cadred` (daemon)

```
packages/daemon/src/
  vcs/
    provider.ts        # VcsProvider + VcsCapabilities interfaces, normalized status/file types
    registry.ts        # VcsRegistry (resolve by kind; detectRoot across providers)
    git-provider.ts    # GitProvider — git CLI, capabilities: worktree/branches/aheadBehind/merge/fileStatus/stage
    perforce-provider.ts # PerforceProvider — p4 CLI: task streams / client workspaces / changelists / health
    none-provider.ts   # plain directory — all capabilities off
    *.test.ts
  projects/
    project-registry.ts# ProjectInfo CRUD, provider detection, persistence, health polling
    worktree-manager.ts# WorktreeInfo lifecycle, create-on-spawn, worktreeRoot, ref/slug naming
    store.ts           # daemon-local persistence (~/.cadre/state.db)
  manager.ts           # spawn resolves target -> cwd; tracks projectId/worktreeId + name; rename
```

- **`GitProvider`** wraps the git CLI: `git worktree add/list/remove`,
  `status --porcelain`, ahead/behind via `rev-list --left-right`, `merge`; fs-watch
  (chokidar over the worktree + `.git/index`/HEAD) → `worktree.status`. `health`
  always `ok` (local).
- **`PerforceProvider`** wraps the `p4` CLI on the owning machine: a worktree =
  task stream + stream/client workspace (`p4 stream`/`p4 client`/`p4 switch`),
  status via `p4 opened`/`p4 status`, divergence from open/shelved vs `p4 sync -n`,
  merge via `p4 integrate`/`merge` + `resolve` + `submit`, discard via `p4 revert`
  + delete client. `needsConnection: true`; `health` reports `unreachable`/
  `unauthenticated` (server down / `p4 login` needed); watch **polls** `p4 opened`
  (no local fs signal for server state). Isolation = `workspace`.
- **`NoneProvider`** — `detectRoot` always matches as a fallback; every capability
  off; sessions attach to the directory.
- **`WorktreeManager`** owns the hybrid create-on-spawn logic, the `worktreeRoot`
  setting + default, ref naming (`cadre/<slug>` for git; a task-stream name for p4),
  and `lastActivityAt`.
- **`SessionManager`** (extended): `spawn` resolves `target` → (worktree, cwd) via
  the provider, stamps `name`/`projectId`/`worktreeId` onto `SessionSummary`, honors
  `session.rename`. Existing spawn/attach/input/permission/role/turn paths unchanged.

The GUI sends intents; the daemon's provider does the work on the owning machine —
the thin-client thesis holds across every VCS.

## GUI (`@cadre/client`)

Reuses `engine/`, `store/`, `fs/`, `dock/`, `theme/`; adds project/worktree state
and reworks the sidebar + explorer + session header. **All VCS-specific rendering is
capability-gated** — the client reads `ProjectInfo.vcs.capabilities`/`refKind` and
never branches on a concrete `kind`.

- **`store/`** — add `Map<projectId, ProjectInfo>` and `Map<projectId, WorktreeInfo[]>`,
  fed by `project.*`/`worktree.*`; `SessionSummary` carries `name`/`projectId`/
  `worktreeId`. **Workspace** redefined to group projects
  (`{ id, name, projectRefs: { machineId, projectId }[] }`), still localStorage-persisted.
- **`WorkspaceSidebar`** — group by **project**; under each VCS project, worktrees
  **sorted by `lastActivityAt`**, each a selectable sub-row with a status pill and
  hover actions (Merge / Discard / ⋯), labeled with the provider's `refKind`; under
  each worktree, **named session** rows (vendor glyph + status dot + presence). A
  clean primary worktree with no sessions stays visible but quiet. Plain projects
  list named sessions directly. Project header shows machine badge + provider kind +
  a **health affordance** (e.g. "Reconnect" / "p4 login" when not `ok`). Top: search,
  ＋ New, workspace switcher.
- **`FileTree`** — status **decorations** (M/A/U/D/conflict + changed-count header)
  from `worktree.status`/file statuses, shown only when `capabilities.fileStatus`;
  worktree-context header; the existing missing-directory empty state wired to
  `worktree.lifecycle`. Plain projects render files with no status column.
- **Session center** — header leads with the **session name** (rename inline), agent
  · worktree(`refKind` label) · status subline; **Merge / Discard / Open Review**
  gated by capabilities. `Chat | Editor | Diff` segments (Diff = status/file-list
  summary now). Composer disabled for observers and read-only mirrors.
- **Spawn flow** — Vendor · Permissions · **Run in: ＋ new worktree from `<base>`**
  (labeled per `isolation`: "worktree" for git, "synced workspace" for p4) or an
  existing worktree; plain project → the folder.
- **Dock** — multiple `session` tabs allowed.
- **Multi-machine / multi-human** — machine badges on projects; add-project picks a
  machine; offline/unauthenticated dims with reconnect/login; **Share** reuses
  Phase 3R. Presence avatars (workspace/worktree/session), role badges (observer ⇒
  locked composer, enforced server-side), attribution, turn pill, approval routing —
  re-surfaced around the new structure (mostly existing).

## Data flow

```
connect:     project.list -> sidebar; worktree.list(project) -> sub-rows; session.list -> named sessions
add project: project.add{machineId,path} -> registry detectRoot picks provider -> project.lifecycle:added
spawn:       worktree.new -> session.spawn{target} -> provider.addWorktree -> worktree.lifecycle:created
             -> SessionManager start (cwd=worktree) -> session.lifecycle:created -> appears under the worktree
agent edits: provider.watch -> worktree.status (+ file statuses) -> explorer decorations + sidebar status
merge:       Merge -> worktree.merge -> provider.merge -> worktree.lifecycle:merged|removed
discard:     Discard -> worktree.remove -> provider.removeWorktree -> worktree.lifecycle:removed
health:      p4 server down/login -> project.lifecycle:health -> sidebar Reconnect/login; project.reconnect retries
rename:      edit title -> session.rename -> SessionSummary.name updated (broadcast)
```

## Error handling

- **Provider operation failures** (merge conflict, remove a dirty worktree, ref
  exists, p4 submit rejected) → actionable error event surfaced inline on the
  worktree/session, never fatal. A conflict leaves the worktree `conflict` with
  guidance ("resolve in your tool, then retry" until the in-app diff/resolve lands).
- **Server-backed health** (Perforce) → `unreachable`/`unauthenticated` render a
  Reconnect / `p4 login` affordance; spawn/worktree commands to an unhealthy project
  are rejected with a clear message. Local git is always `ok`.
- **Worktree dir gone** → `worktree.lifecycle:removed`/status drives the explorer's
  "Recreate / Remove from list" empty state.
- **Plain project** (`none`) → no VCS commands attempted; no status/diff UI.
- **Offline machine** → projects read-only with reconnect; commands rejected clearly.
- **`worktreeRoot` unwritable / sync failure** → create fails with the OS/p4 error
  surfaced; no partial registry entry persisted.
- Malformed frames remain dropped by the transport Zod codec.

## Testing

Headless-first:

- **`VcsProvider` contract**: a shared provider conformance test run against each
  implementation — `detectRoot`, capabilities honored, status/file normalization,
  add/list/remove worktree, merge (clean + conflict), `health`.
- **`GitProvider`** against a temp repo fixture (worktree add/list/remove; clean/
  dirty/ahead/behind; merge clean+conflict; remove-with-dirty rejection).
- **`PerforceProvider`** against a disposable p4 fixture (p4d test server or a faked
  `p4` CLI seam): task-stream/workspace create, `opened`/`status` mapping, integrate+
  resolve+submit, revert+delete-client discard, and `health` (`unreachable`/
  `unauthenticated`) — gated behind an opt-in env (`CADRE_LIVE_P4=1`) like the
  existing live-vendor/relay tests; a faked-CLI unit path runs in CI offline.
- **`WorktreeManager`**: create-on-spawn picks `worktreeRoot`, ref/slug naming,
  `lastActivityAt`; primary-worktree non-removal.
- **`ProjectRegistry` + store**: add/remove + provider detection + persistence across
  restarts; health polling.
- **Protocol**: round-trip + `decode*` for every new command/event; additive
  `SessionSummary` fields; legacy `{ cwd }` spawn still valid; capability-shaped
  `VcsDescriptor`.
- **GUI data layer** (fake socket): events build the sidebar; recent-sort; spawn
  (worktree.new) → worktree+session appear; status decorates the explorer;
  capability gating (a `none` and a `perforce` descriptor render correctly); health
  affordance shows on `unauthenticated`.
- **Components**: sidebar grouping/sort + capability-gated rendering; `FileTree`
  decorations + missing-dir state; session-header rename + Merge/Discard wiring;
  observer locked composer.
- **End-to-end** (in-process `cadred`, temp git repo, stub adapter): add project →
  spawn (auto-worktree) → edit (status) → merge → worktree removed.
- **Manual** (`pnpm tauri dev` against `cadre up`): a real git repo and (if
  available) a real p4 depot — add project, spawn into an auto-worktree, watch
  decorations, merge/discard, confirm a plain folder skips all VCS chrome and a p4
  project surfaces login/health. Reported with observations; no UI success claimed
  without running it.

## Phasing (separate implementation plans)

1. **VCS core + git.** `VcsProvider`/`VcsCapabilities` interfaces, `VcsRegistry`,
   `GitProvider`, `NoneProvider`, `~/.cadre/state.db` persistence, `ProjectRegistry`,
   `WorktreeManager`, and the `project.*`/`worktree.*` protocol commands+events.
   CLI-drivable, fully unit-tested via the provider conformance suite; **no GUI yet**.
2. **Perforce provider.** `PerforceProvider` (p4 CLI: task streams / client
   workspaces / changelists / shelves / health), passing the same conformance suite;
   live test behind `CADRE_LIVE_P4=1`. Validates the abstraction against a
   server-backed, non-worktree VCS.
3. **Spawn integration + session naming.** `session.spawn` `target` resolution +
   auto-worktree-per-agent, `SessionSummary` `name`/`projectId`/`worktreeId`,
   `session.rename`, `worktree.status` watching. Engine e2e through the loop.
4. **Sidebar redesign.** Project → Worktree(recent) → named-session sidebar;
   Workspace redefined to group projects; spawn flow UI; multiple session tabs;
   capability-gated rendering + health affordance.
5. **Explorer decorations + session-header lifecycle.** `FileTree` decorations from
   `worktree.status`, worktree-context header, missing-dir state; session-header
   Merge / Discard / Open Review; Diff segment (status summary). All capability-gated.
6. **Multi-machine + multi-human surfacing.** Machine badges, add-project-on-machine,
   offline/health dimming, Share (Phase 3R) entry points, presence/role/attribution/
   approval re-surfacing. (Mostly wiring existing pieces.)

Plans 2 and 3+ depend on Plan 1; 4 depends on 3; 5 depends on 4; 2 is independent of
3–6 (a second provider behind the same interface) and can land in parallel.

## Deferred / out of scope

- **Additional VCS providers** — `jujutsu`, `mercurial`, `subversion` are
  **designed-for drop-ins** behind `VcsProvider`; not implemented this build.
- **Provider-specific deep features** — e.g. Perforce shelving-as-first-class,
  per-changelist review, stream-spec editing; reachable later via provider
  extensions, not forced into the universal verbs now.
- **Rich in-app diff viewer + conflict-resolution UI** — Diff is a status/file-list
  summary this iteration.
- **Final worktree-storage-location decision** — defaulted centralized behind
  `worktreeRoot`, parked.
- **Remote project/worktree management over the relay** — model is machine-aware;
  the multi-machine UX/protocol path is designed-for, not built (DESIGN.md §5).
- **Shared / daemon-owned workspaces** — workspace stays GUI-local.
