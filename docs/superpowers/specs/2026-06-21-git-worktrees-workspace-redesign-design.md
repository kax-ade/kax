# Git Worktrees & Workspace/Project GUI Redesign — Design

> Status: Draft · Date: 2026-06-21 · Component: `protocol` / `cadred` / `client` (DESIGN.md §4.1, §4.4) · Post-Phase-3R feature

## Purpose

Give CADRE a real **Workspace → Project → Worktree → Session** model and integrate
**git worktrees** as the isolation unit for agents, then redesign the desktop GUI
around it.

Today the model is thin: a *workspace* is a GUI-only, localStorage-only bucket of
sessions (`{ id, name, sessionIds[] }`, see `2026-06-09-workspace-design.md`), a
*session* carries an opaque `cwd` string, and there is **no project, no git
awareness** anywhere in the engine (`packages/protocol`, `cadred`). Running two
agents against the same repo means they fight over one working tree.

This feature introduces **daemon-owned Projects and Worktrees** (the daemon owns
the filesystem and git, so it owns these), makes spawning an agent on a git
project **auto-create an isolated worktree** by default while keeping worktrees
visible and manually manageable, surfaces git **status + one-click Merge/Discard**
inline, and reorganizes the GUI into a Claude/Codex-desktop-style **named-session**
sidebar grouped by project. Plain (non-git) directories remain first-class: they
simply skip the worktree level. The whole thing carries the existing multi-human
(presence, roles, attribution, approvals — Phases 3a–3e, 3R) and multi-machine
(machine-owned projects) layers as an annotation layer, not a rewrite.

**Scope posture: local-first, machine-aware.** Project and Worktree are modeled as
machine-owned entities addressed by `machineId`, so remote operation works later,
but this iteration builds and polishes the **local machine** experience. Browsing
and creating projects/worktrees on *other* machines over the relay is a designed-for
follow-up (DESIGN.md §5 multi-machine).

## Locked decisions (from brainstorming, 2026-06-21)

1. **Hybrid worktrees.** Worktrees are real, visible, first-class objects. Spawning
   an agent on a git project auto-creates an isolated worktree+branch by default;
   the user may also create worktrees by hand, and a worktree is **1-to-many** with
   sessions (several agents can run in one worktree over its life).
2. **Local-first, machine-aware.** Project/Worktree are `cadred`-owned, persisted
   per machine, addressed by `machineId`. Remote project/worktree management over
   the relay is deferred (designed-for).
3. **Phased lifecycle.** Now: worktree **status** (branch, ahead/behind, dirty,
   changed-file count) + one-click **Merge ▸ parent**, **Discard**, and a thin
   **Open PR**. Deferred: a rich in-app side-by-side **diff viewer** and
   conflict-resolution UI (reviewed/merged in the user's own tool until then).
4. **Git/plain split.** A Project has a `vcs` kind (`git` | `none`). Git projects
   get a worktree level; **plain projects skip it entirely** — sessions attach
   directly to the folder, exactly as today. No greyed-out git controls, no empty
   "branch: —" placeholders.
5. **GUI spine = "A composite".** A left sidebar (Project → Worktree[recent] →
   named Sessions) · a per-worktree git-decorated **file explorer** · a session
   center whose header carries the session name + Merge/Discard. Sessions are
   **named conversations** (auto-titled from the first turn, editable), grouped by
   **project**, with worktrees **sorted by most-recent activity**.

### Deferred / open (explicitly parked by the user)

- **Worktree storage location.** One `worktreeRoot` setting drives it; the
  recommended default is **centralized** at `~/.cadre/worktrees/<project>/<branch-slug>/`
  (keeps the repo and its parent pristine, trivial to enumerate and clean up).
  Sibling-of-repo and in-repo (gitignored) are the alternatives; the final default
  is **deferred** and overridable per machine / per project. Until decided,
  implementation uses the centralized default behind the setting.

## Relationship to prior specs

This **extends and partially supersedes** `2026-06-09-workspace-design.md`:

- *Workspace* is redefined from "a bucket of sessions" to **a client-side grouping
  of projects** (a personal view that may span machines). Still GUI-local/persisted
  for now; shared/daemon-owned workspaces remain a later multi-human concern.
- The **file tree gains git decorations** — explicitly listed as deferred in that
  spec; this feature delivers them, fed by the daemon (not computed client-side).
- The **one-session-tab-at-a-time** rule is relaxed: parallel agents are the point,
  so the dock may hold multiple `session` tabs (the controller already supports
  add/focus; we drop the forced single-session replacement).
- The `FileSystem` seam, `dockview` model, Monaco editor, and dock navigation
  (`2026-06-09-dock-file-placement-and-navigation-design.md`) are **reused as-is**.

It builds on Phases 3a–3e and 3R for presence/roles/attribution/approvals and
machine sharing, and on Phase 2 for human-started mirror sessions (which appear as
read-only sessions in the same tree).

## Model

```
Workspace            client-side grouping of projects (spans machines)   [GUI-local]
  └─ Project         a directory on a machine; vcs: git | none           [cadred-owned]
       └─ Worktree   git only: a branch checkout (primary = repo root)    [cadred-owned]
            └─ Session   a running/known agent (Claude or Codex), or a Phase-2 mirror
```

- A **plain** Project has no Worktree level; its Sessions attach to the project
  directory directly.
- A git Project always has a **primary** Worktree = the repo root on its default
  branch (non-removable; "Merge ▸ main" targets it). Additional worktrees are
  CADRE-managed.
- A **Session** runs with `cwd` = its worktree (or plain-project) directory.

### On-disk reality (local machine)

```
~/code/api-server/            PROJECT (git) — the primary worktree (branch main); .git lives here
~/code/design-docs/           PROJECT (plain) — no .git
~/.cadre/
  config.toml                 daemon config (relay url, identity keypair)   [existing]
  state.db                    NEW: Project / Worktree registry (+ session name/links)
  worktrees/api-server/<slug>/ NEW: CADRE-managed worktrees (default worktreeRoot)
~/.claude/projects/<enc cwd>/ vendor transcript, keyed by cwd (unchanged; lines up with Phase 2 mirror)
```

CADRE never moves the user's folders. A linked worktree's `.git` is a *file*
pointing back into the repo's `.git/worktrees/<name>/`; all worktrees share one
real `.git`.

## `@cadre/protocol` additions

New entity schemas (Zod, with `decode*` coverage mirroring existing validation):

```ts
ProjectInfo = {
  projectId, machineId, name,
  path: string,                 // absolute, on the owning machine
  vcs: "git" | "none",
  defaultBranch?: string,       // git only
}

WorktreeStatus = {
  state: "clean" | "dirty" | "conflict",
  ahead: number, behind: number,
  changedFiles: number,         // count for the sidebar/explorer badge
}

WorktreeInfo = {
  worktreeId, projectId,
  branch: string,
  path: string,                 // cwd of sessions in this worktree
  isPrimary: boolean,           // the repo root
  status: WorktreeStatus,
  lastActivityAt: Timestamp,    // drives the sidebar "recent" sort
}

FileEntryStatus = "modified" | "added" | "untracked" | "deleted" | "renamed" | "clean"
// per-file decoration for the explorer (git projects only)
```

`SessionSummary` gains three fields (additive, backward-compatible):

```ts
SessionSummary += {
  name: string,                 // session title; auto-generated, editable; default derives from cwd/first turn
  projectId?: ProjectId,        // for sidebar grouping
  worktreeId?: WorktreeId,      // present for git-project sessions
}
```

New **commands** (added to `ClientCommandMsg`):

```ts
{ type: "project.list" }
{ type: "project.add", machineId, path }                 // daemon detects vcs
{ type: "project.remove", projectId }                    // unregister; does not delete files
{ type: "worktree.list", projectId }
{ type: "worktree.create", projectId, branch, base? }    // git worktree add
{ type: "worktree.remove", worktreeId, deleteBranch? }   // git worktree remove (+ optional branch delete)
{ type: "worktree.merge", worktreeId, into? }            // merge branch into parent (default = defaultBranch)
{ type: "worktree.openPr", worktreeId }                  // thin: push + return a compare URL (host-aware)
{ type: "session.rename", sessionId, name }
```

`session.spawn` is **extended** to take a target intent; the daemon resolves it to
a `cwd` (creating a worktree if asked). The legacy `{ cwd }` form still works:

```ts
SessionSpawn += {
  // one of:
  target?:
    | { kind: "worktree.new", projectId, branch?, base? }   // hybrid default for git projects
    | { kind: "worktree.existing", worktreeId }
    | { kind: "project", projectId }                        // plain project, or the primary worktree
  // `cwd` remains accepted for un-projected spawns (back-compat / ad-hoc)
}
```

New **events** (added to `DaemonEventMsg`):

```ts
{ type: "project.list.result", projects: ProjectInfo[] }
{ type: "project.lifecycle", change: "added" | "removed", project: ProjectInfo }
{ type: "worktree.list.result", projectId, worktrees: WorktreeInfo[] }
{ type: "worktree.lifecycle", change: "created" | "removed" | "merged", worktree: WorktreeInfo }
{ type: "worktree.status", worktreeId, status: WorktreeStatus, files?: { path, status: FileEntryStatus }[] }
```

`worktree.status` is the live channel: as the agent edits or git state changes, the
daemon pushes updated status (and, on demand for the open explorer, per-file
decorations). It is **plaintext routing/metadata** (like `session.lifecycle` and
`presence`), not session content — consistent with the relay's ciphertext boundary
(DESIGN.md §8, Phase 0b).

## `cadred` (daemon)

New seams, each focused and independently testable; the existing `SessionManager`
is extended, not rewritten.

```
packages/daemon/src/
  git/
    git-service.ts     # GitService — git CLI wrapper (one process per machine)
    git-service.test.ts
  projects/
    project-registry.ts# ProjectInfo CRUD, vcs detection, persistence
    worktree-manager.ts# WorktreeInfo lifecycle, create-on-spawn, worktreeRoot, slug/branch naming
    store.ts           # daemon-local persistence (~/.cadre/state.db)
  manager.ts           # spawn resolves target -> cwd; tracks projectId/worktreeId + name; rename
```

- **`GitService`** wraps the git CLI on the owning machine:
  - `detectVcs(path)` → `git | none`; `listWorktrees(repo)`; `addWorktree(repo, branch, base, dest)`;
    `removeWorktree(path, deleteBranch?)`; `status(path)` → `WorktreeStatus` (`git status --porcelain`,
    ahead/behind via `rev-list --left-right`); `fileStatuses(path)` for explorer decorations;
    `merge(worktreePath, into)`; `currentBranch(path)`.
  - A **watcher** (chokidar over the worktree + its `.git/index`/HEAD) debounces and emits
    `worktree.status` so the GUI updates live as the agent works. Reuses the Phase 2 `FileTailer`
    watching discipline where practical.
- **`WorktreeManager`** owns the hybrid create-on-spawn logic, the `worktreeRoot`
  setting (default centralized `~/.cadre/worktrees/<project>/<slug>`), and branch
  naming (default `cadre/<slug>` from the session name/first prompt; user may name).
  It records `lastActivityAt` for the recent-sort.
- **`ProjectRegistry`** persists `ProjectInfo` in `~/.cadre/state.db` and detects
  `vcs` on add. Session `name`/`projectId`/`worktreeId` persist alongside.
- **`SessionManager`** (extended): `spawn` resolves `target` → (worktree, cwd),
  creating the worktree via `WorktreeManager` when `kind: "worktree.new"`; stamps
  `projectId`/`worktreeId`/`name` onto the `SessionSummary`; honors `session.rename`.
  Existing spawn/attach/input/permission/role/turn paths are otherwise unchanged.

Git operations always run on the machine that owns the project (the daemon with the
files). This keeps the thin-client thesis: the GUI sends intents, never shells out.

## GUI (`@cadre/client`)

Reuses the `engine/`, `store/`, `fs/`, `dock/`, `theme/` seams; adds project/worktree
state and reworks the sidebar + explorer + session header.

- **`store/`** — add `Map<projectId, ProjectInfo>` and `Map<projectId, WorktreeInfo[]>`,
  fed by `project.*`/`worktree.*` events; `SessionSummary` now carries `name` +
  `projectId` + `worktreeId`. **Workspace** redefined to group *projects*
  (`{ id, name, projectRefs: { machineId, projectId }[] }`), still localStorage-persisted.
- **`WorkspaceSidebar`** (reworked) — group by **project**; under each git project,
  list **worktrees sorted by `lastActivityAt`** (recent first), each a selectable
  sub-row with a status pill (`running` / `review · +N −M` / `clean`) and hover
  actions (Merge / Discard / ⋯); under each worktree, **named session** rows (vendor
  glyph + status dot + presence avatars). A clean primary worktree with no sessions
  stays visible but quiet. Plain projects list named sessions directly (no worktree
  level). Top: search, **＋ New**, workspace switcher; project header shows the
  machine badge (💻 local / 🖥 remote) and ⋯ (add/share/settings).
- **`FileTree`** (extended) — git **decorations** (M/A/U/D + changed-count header)
  from `worktree.status`/file statuses; header pins the worktree context; the
  existing missing-directory empty state ("worktree merged & removed → Recreate /
  Remove") is wired to `worktree.lifecycle`. Plain projects render files with no
  status column. `FileSystem` seam unchanged.
- **Session center** — header leads with the **session name** (rename inline), with
  agent · worktree · status as a subline; **Merge / Discard / Open PR** for git
  worktrees (absent for plain). `Chat | Editor | Diff` segments (Diff = a status/
  file-list summary now; rich side-by-side diff deferred). Composer disabled for
  observers and read-only mirrors.
- **Spawn flow** — Vendor (Claude/Codex) · Permissions (Prompt/Auto) · **Run in: ＋
  new worktree from `<base>`** (hybrid default) *or* an existing worktree; for a
  plain project, "Run in" is the folder.
- **Dock** — multiple `session` tabs allowed (relaxing the v1 single-session rule).

### Multi-machine & multi-human (annotation layer)

- **Machine**: each Project carries `machineId`; the sidebar shows a machine badge;
  **Add project** picks a machine; an offline machine dims its projects with a
  reconnect affordance. Local machine is built/polished now; remote project listing
  + git ops over the relay are deferred (the protocol is already machine-addressed).
- **Human**: presence avatars at workspace/worktree/session levels; role badges
  (owner/collaborator/**observer ⇒ locked composer**, enforced server-side per
  Phase 3d/3R); per-message attribution; the soft turn pill (Phase 3b); approvals
  routed to all collaborators (Phase 3c). **Share** reuses Phase 3R machine sharing.
  Most of this already exists and is simply re-surfaced around the new structure.

## Data flow

```
connect:     project.list -> sidebar projects; worktree.list(project) -> worktree sub-rows; session.list -> named sessions
add project: project.add{machineId,path} -> daemon detects vcs -> project.lifecycle:added
spawn:       "＋ New" (worktree.new) -> session.spawn{target} -> WorktreeManager.create -> worktree.lifecycle:created
             -> SessionManager start (cwd=worktree) -> session.lifecycle:created -> appears under the worktree
agent edits: GitService watcher -> worktree.status (+ file statuses) -> explorer decorations + sidebar status pill
open file:   FileTree -> controller.openFile(sessionId, path) -> Monaco (FileSystem seam, unchanged)
merge:       "Merge" -> worktree.merge{worktreeId,into} -> GitService.merge -> worktree.lifecycle:merged|removed
discard:     "Discard" -> worktree.remove{worktreeId} -> git worktree remove -> worktree.lifecycle:removed
rename:      edit title -> session.rename -> SessionSummary.name updated (broadcast)
```

## Error handling

- **Git failures** (merge conflict, remove a dirty worktree, branch already exists,
  detached HEAD) → the daemon returns an actionable error event; the GUI surfaces it
  inline on the worktree/session, never fatal. A merge conflict leaves the worktree
  in `conflict` state with guidance ("resolve in your tool, then retry" until the
  in-app diff/resolve UI lands).
- **Worktree dir gone** (merged & removed out-of-band) → `worktree.status`/lifecycle
  drives the explorer's existing "Recreate / Remove from list" empty state.
- **Plain project** → no git commands attempted; no status/diff UI.
- **Offline machine** → its projects render read-only with reconnect; spawn/worktree
  commands to it are rejected with a clear message.
- **`worktreeRoot` unwritable / disk full** → worktree.create fails with the OS error
  surfaced; no partial registry entry persisted.
- Malformed frames remain dropped by the transport Zod codec (unchanged).

## Testing

Headless-first, mirroring the engine/store discipline:

- **`GitService`** against a temp repo fixture: detect vcs; add/list/remove worktree;
  status (clean/dirty/ahead/behind); file statuses; merge (clean + conflict);
  remove-with-dirty rejection.
- **`WorktreeManager`**: create-on-spawn picks `worktreeRoot`, slug/branch naming,
  records `lastActivityAt`; primary-worktree non-removal.
- **`ProjectRegistry` + store**: add/remove + vcs detection + persistence across
  daemon restarts.
- **Protocol**: round-trip + `decode*` for every new command/event; `SessionSummary`
  additive fields; legacy `{ cwd }` spawn still valid.
- **GUI data layer** (fake socket via `socketFactory`): project/worktree events build
  the sidebar; recent-sort; spawn(worktree.new) → worktree+session appear; status
  event decorates the explorer; merge removes the worktree.
- **Components**: sidebar grouping/sort + plain-vs-git rendering; `FileTree`
  decorations from fake status + missing-dir state; session header rename + Merge/
  Discard wiring; observer locked composer.
- **End-to-end** (in-process `cadred`, temp git repo, stub adapter): add project →
  spawn (auto-worktree) → edit (status updates) → merge → worktree removed — the
  worktree analogue of the existing GUI e2e.
- **Manual** (`pnpm tauri dev` against `cadre up`): add a real repo, spawn an agent
  into an auto-worktree, watch decorations update, merge/discard, confirm a plain
  folder skips all git chrome. Reported with observations; no UI success claimed
  without running it.

## Phasing (separate implementation plans)

Built as independently-testable plans, each leaving the app working and tested:

1. **Core git + entities.** `GitService`, `ProjectRegistry`, `WorktreeManager`,
   `~/.cadre/state.db` persistence, and the `project.*` / `worktree.*` protocol
   commands+events. CLI-drivable and fully unit-tested; **no GUI yet**.
2. **Spawn integration + session naming.** `session.spawn` `target` resolution +
   auto-worktree-per-agent, `SessionSummary` `name`/`projectId`/`worktreeId`,
   `session.rename`, `worktree.status` watcher. Engine e2e through the loop.
3. **Sidebar redesign.** Project → Worktree(recent) → named-session
   `WorkspaceSidebar`; Workspace redefined to group projects; spawn flow UI;
   multiple session tabs.
4. **Explorer git decorations + session header lifecycle.** `FileTree` decorations
   from `worktree.status`, worktree-context header, missing-dir state; session-header
   Merge / Discard / Open PR; Diff segment (status summary).
5. **Multi-machine + multi-human surfacing.** Machine badges, add-project-on-machine,
   offline dimming, Share (Phase 3R) entry points, and presence/role/attribution/
   approval re-surfacing around the new structure. (Mostly wiring existing pieces.)

Plans 2–5 depend on Plan 1; 4 depends on 3's sidebar; 5 layers onto 3–4.

## Deferred / out of scope

- **Rich in-app diff viewer + conflict-resolution UI** — Diff is a status/file-list
  summary this iteration; side-by-side review and in-app conflict resolution come later.
- **Final worktree-storage-location decision** — defaulted centralized behind
  `worktreeRoot`, parked per the user.
- **Remote project/worktree management over the relay** — model is machine-aware;
  the multi-machine UX/protocol path (listing + git ops on other machines) is
  designed-for, not built (DESIGN.md §5).
- **Shared / daemon-owned workspaces** — workspace stays GUI-local.
- **Rich PR/host integration** — `worktree.openPr` is a thin push + compare-URL;
  deeper GitHub/host integration is later.
- **Non-git VCS** (hg/svn) — `vcs` enum leaves room; only `git` is implemented.
