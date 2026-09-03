# Subagents: child sessions a conversation starts and talks to

**Date:** 2026-09-02
**Status:** superseded by `2026-09-03-native-subagents-design.md` — CADRE-managed subagents were withdrawn the next day; the pane, strip, previewer list and `SessionSummary.parentSessionId` carry over to the native children.
**Scope:** `packages/protocol`, `crates/cadre-daemon`, `crates/cadre-daemon-support`, `packages/client`

## 1. What this is

A **subagent** is a real CADRE session — Claude or Codex — started *from* another session and
linked to it. The parent is the conversation the person is working in; a subagent is a helper they
delegate a piece of work to, watch, and can type into.

The desktop client gets four things:

1. **Start one.** Under the plan/agent board of the open chat, a strip with `+ Claude` and `+ Codex`
   starts a subagent in the parent's folder on the parent's machine.
2. **See the running ones.** The same strip lists the subagents that are still executing.
3. **Open one.** Clicking a subagent opens its transcript in the **right group** (buddy mode's
   reference column), with the ordinary composer — so a person can send it messages, approve its
   tools, and watch it work, without leaving the parent chat.
4. **See all of them.** The right group's main page (the previewer's empty state, `PreviewEmpty`)
   lists every subagent of the active chat — running and exited — and opens one on click.

### What this is *not*

- Not Claude Code's own `Task`-tool subagents. Those already render in `AgentBoard` (derived from
  `Task` tool calls in the transcript); they are non-interactive and not CADRE sessions. Both kinds
  keep their own rows; nothing is folded together.
- Not a daemon↔daemon link or a cross-machine subagent. A subagent runs on its parent's machine.
- Not an orchestration protocol. The parent agent does not learn about the subagent, and nothing
  routes the subagent's output back into the parent. The **person** is the coordinator: they read
  one, type into the other. Wiring the two agents together is a later design.
- Not a fork. A fork copies a transcript; a subagent starts empty.

## 2. Model

### 2.1 One new fact: `parentSessionId`

A subagent is a session whose summary carries `parentSessionId`. Everything else about it —
attach, input, approvals, turn lock, presence, archive, `done`, rename — is what every session
already has, because it **is** a session. The client's `sessions` map holds it beside its parent;
the sidebar hides it; the parent's surfaces show it.

**Protocol** (`packages/protocol`):

- `SessionSpawn.parentSessionId?: SessionId` — "start this as a subagent of that session".
- `SessionSummary.parentSessionId?: SessionId` — echoed on every roster row and lifecycle event
  for the child, for the life of the session and across daemon restarts.

Both optional and additive: an older daemon ignores the request field and spawns a plain session; an
older client never sees the summary field and lists the child as an ordinary session (which it is).

Rust types are regenerated (`pnpm --filter @cadre/protocol generate`, then
`cargo run -p cadre-protocol --bin generate`); `generated.rs` is never hand-edited.

Not to be confused with `ArchiveCreateRequest.parentSessionId`, which records *fork lineage* in the
archive. A subagent is not a branch of its parent's transcript, so the archiver is **not** handed the
subagent parent — that field keeps its one meaning.

### 2.2 Daemon: spawn, remember, echo

`SessionManager::spawn` (`crates/cadre-daemon/src/ops.rs`):

1. If `parentSessionId` is set and the daemon has no summary for it, refuse with
   `unknown parent session <id>` through the same `emit_error` every other spawn refusal uses. A
   subagent whose parent this daemon cannot see would be listed nowhere.
2. If `parentSessionId` is set and the request names neither `cwd` nor `target`, **inherit** the
   parent's `cwd`, `projectId` and `worktreeId`. The client therefore never has to reconstruct a
   spawn target from a summary; the daemon, which has the row, does it.
3. Everything else proceeds exactly as a plain spawn — same adapter resolution, same reserved-flag
   gates, same conversation record, same archiver.
4. **After the adapter has started** and before `register`, the link is recorded in
   **`session_meta`** and stamped onto the summary, then persisted once the state guard drops.
   After rather than before the start, because `save` writes the whole set: a link recorded for a
   spawn the adapter then refused would be a row for a session that never existed, written to the
   table by the next rename and charged against the cap.

`session_meta` (`crates/cadre-daemon-support/src/session_meta.rs`) grows a third field,
`parent_session_id: Option<String>`, beside `name` and `done`:

- Same table, one additive `MIGRATIONS` entry (`ALTER TABLE session_meta ADD COLUMN
  parent_session_id TEXT`), same whole-set `save`, same boot-time hydration, same cap and the same
  `touch` refresh — a running subagent keeps its row's place. `is_empty()` accounts for it, so a row
  that holds only a parent link is kept.
- `SessionMetaSet::set_parent(session_id, parent, now) -> bool`, the same idempotent contract as
  `set_done`/`set_name`.
- `State::apply_session_meta` copies the stored link onto the summary — the one rehydration seam
  every summary already passes through, which is what makes the link survive a restart and appear
  on a discovered (dead) subagent's row exactly as `done` does.

Why here rather than a new table: the module's rationale — per-session, keyed by `session_id`
because `conversation_id` is `None` for mirrors, read synchronously at boot, written through on
change, bounded — is the rationale for this field too, and a second table would be a second copy of
the cap and the eviction order to keep in step. The module doc's "two fields, one mechanism" becomes
"three fields, one mechanism", and says which one is not a person's gesture.

The link is **write-once**: nothing re-parents a session, and nothing clears the link.

### 2.3 Client: where a subagent lives

**Store.** No new slice. Two pure selectors in a new `packages/client/src/store/subagents.ts`:

- `subagentsOf(sessions, parentId): SessionSummary[]` — children ordered by `startedAt`.
- `isSubagent(summary): boolean` — `parentSessionId !== undefined`.

`buildChatListModel` (`components/session-list.ts`) drops subagents from the sidebar: they are
reachable from their parent, and a top-level row for each would double-list every delegation.

**Spawning.** `Controller.spawnSubagent(parentSessionId, vendor)`:

- Sends `session.spawn { machineId: parent.machineId, vendor, parentSessionId, requestId }` — no
  `cwd`, no `target`; the daemon inherits (§2.2). Args are empty: the subagent takes the machine's
  default adapter and model. (Model choice is deferred; the composer's model picker works on the
  child once it is open.)
- Registers the `requestId` in `pendingSpawnRequests` like every spawn, so a refusal is attributed
  and banners correctly, **and** in a new `pendingSubagentOpens: Set<requestId>`.
- On the `created` that echoes a pending id, the controller pushes the child onto
  `store.subagentsToOpen` (a list, not a slot: two chats' answers can land in one event batch). It
  does **not** call `openSession`: the parent stays the active session, and a subagent is never
  `activeSessionId` (see §2.4). `selectOnNextCreate` is left alone for the same reason.
- `AppShell` drains `subagentsToOpen`: it calls `openSubagentEditor(id)` for each and takes those
  ids off. That is the same shape as the `activeSessionId → openSessionEditor` effect, and keeps
  the controller free of workbench imports.
- Every pending entry is settled by *some* answer: the correlated `created` or refusal; an
  uncorrelated refusal (oldest entry, buttons re-enabled, nothing opened); the parent's machine
  leaving the pool, or the parent leaving the roster; and the connection's own teardown, which
  empties this map alongside every other pending-spawn map.

**The strip.** `components/SubagentStrip.tsx`, mounted in `SessionPanel` directly under
`<AgentBoard>` (the plan and Task-tool board — "below the tasks"). Always rendered for a live
session, because it carries the start buttons:

```
Subagents · 2 running                         [+ Claude] [+ Codex]
  ● claude  Refactor the parser tests          working
  ● codex   Write the migration                idle
```

- Rows: **running** subagents only (`status === "running"`). Label is the session's display name
  (`sessionTitle`) with a vendor mark. Status comes from the summary alone — the strip does not
  attach to a child's transcript, so it does not claim to know whether the child is mid-turn.
  Click → `openSubagentEditor(id)`.
- Start buttons are disabled with the machine's own reason when the vendor is unavailable on the
  parent's machine (`vendorAvailability`, the check the draft uses). While a spawn is in flight
  both buttons are disabled: the controller keeps `subagentSpawning: ReadonlySet<parentSessionId>`
  in the store, set on send and cleared when the correlated `created` or refusal arrives.
- Hidden when the parent is not `alive` **and** has no running subagents — a dead conversation is
  not a place to start delegating from, but children it started are still shown while they run.
- Renders nothing inside a subagent's own pane (a subagent of a subagent is out of scope; the
  strip checks `isSubagent(self)`).

**The pane.** `workbench/subagentPane.tsx`, modelled on `previewPane.tsx`:

- `SubagentEditorInput(sessionId)` with resource `cadre-subagent:/<sessionId>`, `typeId
  cadre.subagentEditor`, `matches()` by session id. Its name is the child's `sessionTitle`,
  refreshed by the same `watchSessionLabels` hook that renames session tabs.
- `SubagentEditorPane` mounts `<SessionPanel sessionId={id} kind="chat" onOpenView={…} />` through
  `addPortal`. The panel's own header, composer, approvals and turn lock all work unchanged: they key
  on the `sessionId` prop, not on `activeSessionId`. The view switch inside it still offers
  terminal/diff for the child.
- A serializer (`{ v: 1, sessionId }`) so an open subagent tab survives reload, and an editor
  resolver on `cadre-subagent:/**` so buddy mode's I4 memory can reopen it from its resource with
  `openEditor({ resource })`.
- `openSubagentEditor(sessionId)` opens or focuses the tab, with no group named — so
  `directBuddyOpens` files it as a reference and creates the right group if needed.

### 2.4 Buddy layout: a subagent is a reference

This is the load-bearing decision. Buddy mode's I1 says the left group holds **exactly one**
session editor and closes any other; a subagent that counted as a session would either evict the
parent or be closed itself. So a subagent editor is a **reference** — a different input type with
a different scheme — and every buddy rule then applies unchanged:

- `sessionIdOf()` answers `undefined` for it (its resource is not `cadre-session:`), so
  `describe()` files it under `reference` with its resource, `roleOf()` sends an open to the right
  group, and `planBuddyLayout` never closes it.
- I4 remembers it per parent session like any file, and restores it on switching back. Two seams
  need to know the scheme: `exists(resource)` answers from the store (`sessions.has(id)`) instead
  of `IFileService`, which would throw on the unknown scheme and drop the tab quietly; and
  `openReference` already goes through `openEditor({ resource })`, which the new resolver handles.
  `BuddyLayoutDeps` gains `sessionExists(sessionId): boolean` for the first.
- `onDidChangeActiveSession` never fires for it (it is not a `SessionEditorInput`), so focusing a
  subagent tab does not move `activeSessionId`, the sidebar highlight, or the parent's turn lock.
  The parent stays "the conversation"; the child is something open beside it.
- In `workbench` layout mode nothing is enforced and the tab opens wherever VS Code puts it, as
  every other editor does.

`SessionPanel` for the child calls `controller.attach` on mount and `detach` on unmount, exactly
as the parent's pane does — the connection subscribes to the child's events for as long as its tab
is open, and no longer.

### 2.5 The right group's main page

`PreviewEmpty` gains a **Subagents** section above the existing Choose-file / Search actions,
present only when the active session has at least one subagent:

```
Subagents of “Fix the flaky e2e”
  ● claude   Refactor the parser tests     running · 4m
  ○ codex    Write the migration           ended · 12:41
  ○ claude   Investigate the 401           ended · 11:02
```

Every child, running and ended, newest first; click opens it (§2.3). Rows read from the store
(`subagentsOf(sessions, activeSessionId)`); the page needs no new data. The section is omitted, not
rendered empty, when there are none — the page is the previewer's empty state first.

### 2.6 Failure and edges

| Case | Behaviour |
|---|---|
| Vendor missing on the machine | Button disabled with the daemon's `unavailable` sentence, as the draft does |
| Spawn refused (adapter, reserved flag, unknown parent) | The refusal is attributed by `requestId` and shows in `SpawnFailureNotice`; the pending button resets |
| Parent is a mirror (discovered, not spawned by CADRE) | Allowed: the parent needs only a summary on this daemon |
| Parent ends while children run | Children keep running; the strip still lists them under the (dead) parent's pane, and the main page lists them |
| Subagent ends | Leaves the strip; stays on the main page as `ended`; its tab stays open if it was open |
| Daemon restart | Link rehydrates from `session_meta`; a child whose transcript discovery re-adopts shows under its parent again |
| Subagent tab restored before the roster arrives | The pane shows the ordinary "session not found" state until the summary lands; buddy mode treats it as a reference throughout, since the role is decided by scheme, not by the store |
| Session-meta cap evicts the link | The child becomes an ordinary top-level session; the name and `done` of a session are lost the same way, and the cap's `touch` refresh makes it unlikely for anything still on disk |
| Subagent of a subagent | Not offered (strip hidden in a child's pane); the daemon does not forbid it |

## 3. Testing

Every behaviour below has a test that fails without the change.

**Protocol.** Schema round-trip: `SessionSpawn` and `SessionSummary` accept and preserve
`parentSessionId`; `generated_fresh` and `schema/generated.test.ts` prove the artifacts and
`generated.rs` are regenerated.

**Daemon** (`crates/cadre-daemon/tests`):
- spawn with `parentSessionId` for a known parent → `created` summary carries it; `session.list`
  carries it.
- spawn with an unknown parent → refusal names the parent id, nothing registered.
- spawn with a parent and no `cwd`/`target` → child's `cwd`, `projectId`, `worktreeId` equal the
  parent's.
- spawn with a parent **and** an explicit `cwd` → the explicit `cwd` wins.
- restart with a `session_meta` store → the rehydrated summary carries the link.
- `session_meta` unit tests: `set_parent` idempotency, `is_empty` with only a parent, migration of
  a pre-column database.

**Client** (vitest):
- `subagentsOf` / `isSubagent`; `buildChatListModel` hides children.
- Controller: `spawnSubagent` sends the right frame; `created` echoing its `requestId` sets
  `subagentToOpen` and does **not** change `activeSessionId`; a foreign `created` does not.
- `SubagentStrip`: lists running children only; buttons disabled with the unavailability reason;
  click calls the open seam; hidden inside a child.
- `PreviewEmpty`: renders all children with status; omitted when none.
- `buddyLayout` planner: an editor with a `cadre-subagent:` resource and no `sessionId` is a
  reference; `exists` consults the store for that scheme.

**Scenarios + e2e** (`scenarios/registry.tsx`, Playwright):
- `session-subagents-strip`: a parent with two running children and one ended — the strip shows
  two rows and both buttons.
- `session-subagents-open`: clicking a row opens the child in the right group; the parent stays
  in the left group and stays highlighted in the sidebar.
- `preview-empty-subagents`: the main page lists three children with statuses.

Screenshots via `pnpm --filter @cadre/client screenshots` before claiming any of it renders.

## 4. Out of scope, recorded

- Choosing model / mode / adapter at spawn (use the child's composer picker after it opens).
- Passing the first prompt with the spawn (type it into the child's composer, which is open and
  focused the moment it lands — the same first-message path a draft uses is available if this
  turns out to matter).
- Parent-agent awareness of the child; routing the child's result back.
- Nested subagents in the UI.
- CLI (`cadre run --parent`), though the protocol field makes it a one-flag addition.
