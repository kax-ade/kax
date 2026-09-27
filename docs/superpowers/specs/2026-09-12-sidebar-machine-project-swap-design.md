# Sidebar: machine over project, projects as groups

**Date:** 2026-09-12
**Status:** approved, in implementation

## Why

The sidebar's scope chain is workspace → **project** (selected) → machine (grouped) → sessions. That
puts the axis a person changes *least* in the selector and the axis they navigate *by* in the
headings. With a single local daemon — the normal case — the machine grouping is one heading over
everything, so the list degenerates to the flat list the grouping was added to prevent, while the
project switcher hides the structure that would have organised it.

This inverts the two, and adds the shortcuts a list this long needs.

## What changes

### 1. Scope chain

```
workspace (rail, unchanged)
  └─ machine          ← single-select, in the top switcher box
       └─ project     ← rendered in parallel as group headers
            └─ session
```

The machine switcher replaces `ProjectSwitcher` in `AppShell.tsx:673`. Exactly one machine is
selected; there is no "all machines" entry. A project spanning two machines is seen one machine at a
time — accepted, and the reason the switcher marks each entry's online state.

### 2. The active project becomes derived, not selected

`activeProjectKey` stops being user-set. It is read from the **focused editor tab**:

| focused tab | active project |
|---|---|
| a session | the project that session's `cwd` resolves to |
| a plugin tab, Settings, Plugin Store, Members | **`undefined`** |

**There is a third state, and it is not `undefined`-the-answer.** `sessionEditorActive` is
tri-state: `undefined` means *no editor has reported yet*, which is where a freshly opened window
sits. The derivation does nothing at all while it holds, and whatever the boot restored stands.
Collapsing that into `false` cost a regression — the sidebar cleared `activeProjectKey` on mount,
before any tab existed, and `useRememberedSession` reads that key to decide which conversation to
put the reader back in, so the session they left open was silently not restored.

The same collapse made seeding a scope impossible from outside: the sidebar owns the key now, so a
caller that set `activeProjectKey` had it overwritten the moment the list mounted. Scenarios name a
**session** instead (`workbenchScenario`'s `activeSession`), which says the same thing in the terms
the app uses.

`undefined` is a real state, not a fallback to the last value. Consequences, both accepted:

- The workbench explorer roots (`main.tsx:270-290` → `workbench/roots.ts`) **empty** on a
  no-project tab and repopulate on return.
- A pinned project-scoped plugin opened while no project is active falls back to the existing
  `PluginTargetDialog`. Opened while a session tab is focused — the common case — it binds without
  asking.

`selectionMemory`'s per-scope project recall is retired for project; the equivalent memory is now
per-workspace **machine** selection.

### 3. Project groups, and what a project's folders are

A project's folders are the **union** of:

- its own `ProjectInfo.path`,
- every `WorktreeInfo` carrying its `projectId` (`protocol/src/vcs.ts:52`),
- every `OrgCheckoutInfo` under the matching `OrgProjectNode` (`protocol/src/relay.ts:1504`).

No schema change: both records ship today. This is what makes `C:/work/cadre` and its sibling
worktree `C:/work/cadre-sidebar` one group rather than two — `machine-overview.ts:99
projectIdForCwd` deliberately refuses sibling prefixes, so worktree folds are additive to it rather
than a change of its rule.

`groupBy` toggles the header keying:

| `groupBy` | one header per |
|---|---|
| `"project"` (default) | project — all its folders' sessions together |
| `"folder"` | distinct folder — each folder under its own header |

Stored per machine, in the existing `machineSessionViews` record (`store.ts:295`), beside `sort` and
`window`. Edited from the machine switcher's menu, which also inherits `sort` and `window` from the
retired `MachineRowMenu`.

### 4. Pinned bands

Two bands above the groups, each hidden when empty:

```
◈ PLUGINS   📌     ← pinned plugins
● SESSIONS  📌     ← pinned sessions
──────────────
▾ cadre  ⋯ ✎ +    ← project groups
```

Heading text is `Plugins` and `Sessions`; the pin glyph in each heading is what says these are
curated rather than complete. Pinned *plugins* are a new persisted map; pinned *sessions* already
exist (`store/sessionPins.ts`) and keep their key and their behaviour, but are now **hoisted into
their own band** instead of sorting to the top within a machine's list.

The `CHATS` heading stays, with its meaning unchanged and its reach smaller than the design first
assumed. The production path already passes `heading={false}` (`workbench/views.tsx:191`) because the
VS Code pane draws its own title — so our `<h2>` renders only in scenario frames and component tests,
where nothing else names the region. Removing it would have churned ten call sites to delete
something the app never shows, and would have left those frames unlabelled. The collision with the
`Sessions` band it was meant to avoid does not arise, because the two never render together.

### 5. Project header card

Hover (or keyboard-focus) on a project header opens a card:

```
┌───────────────────────────┐
│ 🗀 cadre              📌 │  ← pin toggle
│ 💬 2 sessions             │
│ ─────────────────────────  │
│ 🗀 C:\work\cadre          │  ← every folder
│ 🗀 C:\work\cadre-sidebar  │
│ ─────────────────────────  │
│ ⚙ Edit project            │  → ProjectSettingsModal
└───────────────────────────┘
```

This is where a path belongs. `ProjectSwitcher.tsx:36` already argues the case: a path repeated on
every session row "says the same thing twenty-five times and buries the thing that differs". The
card says it once, per project, on demand — and with multi-folder projects it has several to say.

Pinned projects sort above unpinned ones. This is the third pin axis (plugins, sessions, projects);
all three are client-local preferences in the settings document, none touches the protocol.

The health affordance lives here too, which the first implementation missed: `ProjectHealthAction`
hung under `ProjectSwitcher` and nothing replaced it, so a reader whose checkout could not be reached
had no surface anywhere that said so. The button is in the card, beside the folders those checkouts
are, with a mark on the closed heading so a broken project is discoverable without a hover.

Each group is a `role="group"` named after its project. The rows under a heading are a set and
nothing declared it — a screen reader met one long run of session buttons with headings scattered
through them, and had to remember which heading it last passed to know which project a row was in.

### 6. Controls that move

| was | now |
|---|---|
| `ProjectSwitcher` project list | machine switcher |
| `Add project…` | machine switcher menu (a project is added *to a machine*) |
| `Project settings…`, `Share…`, health | project header `⋯`, and the card's `Edit project` |
| `Workspace settings…`, `Invite people…` | already `WorkspaceNav` rows; the duplicates go |
| `New workspace…` | the rail |
| `MachineSection` header (sharing toggle, this-machine badge, cached badge, health) | machine switcher row |
| `MachineRowMenu` (sort, horizon) | machine switcher menu, joined by `Group by` |
| ONLINE / OFFLINE headings | a per-entry mark inside the switcher menu |
| `MachineNewChatButton` (one per machine) | `+` per project header (starts in that project), plus one beside the switcher (choose folder) |

## Architecture

A new **`components/sidebar-tree.ts`** owns the display tree. It is pure, React-free, and
independently testable.

```
session-list.ts            machine-overview.ts
  buildChatListModel()  ←──  groupSessionsByMachine()
        │                          │
        │  entries, hosts,         │  MachineGroup.projects[]
        │  discovered, buckets ◄───┘
        ▼
  sidebar-tree.ts
    buildSidebarTree({ model, activeMachineId, groupBy, pins, view, … })
        │
        ▼  { pinnedPlugins[], pinnedSessions[], groups: SidebarGroup[] }
  ChatList.tsx ── SessionGroup.tsx ── ProjectCard.tsx
                  PinnedBands.tsx
```

**`session-list.ts` changes by two additive fields.** Its walk at `:892-1052` already visits every
`(machine, entry, sessions)` triple to accumulate `entry.sessionCount`, then discards all but the
active entry. It gains `buckets: SessionBucket[]` recording those triples. Every existing field keeps
its meaning, so `session-list.test.ts` (1,689 lines) stays green and any red in it is a real
regression rather than churn.

It also gains **`rosterHosts`**, which was not in the original design and was added after
implementation review found the defect it fixes. `hosts` is scoped to the active project — harmless
while a control chose that project, wrong once it is derived: with a plugin tab focused there is no
active project, the model falls back to its first entry, and a relay machine holding sessions only in
another project would drop out of the machine switcher. Which machines vanished would then depend on
a fallback the reader never chose. `rosterHosts` is every machine, with the same naming and the same
`known`/`seeded` rules; only the listing test differs.

The same review found that **`useChatListModel` was not passing `worktrees`**, leaving the entire
fold inert in the running app while every unit test stayed green — those tests call
`buildChatListModel` directly and supply the listing themselves. Only an e2e test holds that wiring
down, which is why one is listed below.

`ChatList.tsx` (909 lines) splits: `ChatList` (bands + iteration), `PinnedBands`, `SessionGroup`
(header, `⋯`, `+`, card trigger), `ProjectCard`. `MachineSection.tsx` is retired into
`MachineSwitcher.tsx`.

## State

New and changed fields in `PersistedSettings` (`store.ts:968`):

| field | shape | scope |
|---|---|---|
| `activeMachineId` | `string \| undefined` | per workspace, via `selectionMemory` |
| `machineSessionViews[id].groupBy` | `"project" \| "folder"`, default `"project"` | per machine |
| `pinnedPlugins` | `Record<string, true>` keyed `[machineId, pluginId]` | global |
| `pinnedProjects` | `Record<string, true>` keyed by project entry key | global |
| `pinnedSessions` | unchanged | global |

Each new map gets a loader/validator beside `store/sessionPins.ts`, following its shape: a
JSON-encoded tuple key, and a loader that drops any entry that does not parse back to the right
arity and types. Malformed persisted settings must degrade to "not pinned", never throw.

## Error handling

- **A pin naming something gone** (deleted session, uninstalled plugin, removed project) renders
  nothing and is not an error. The band hides when it empties.
- **The selected machine disappears** from the roster — unenrolled, workspace switched: fall back to
  the first roster entry, exactly as `buildChatListModel:1105` already falls back for a project key
  that names nothing.
- **The selected machine goes offline**: its sessions stay listed from the last snapshot, the
  switcher row carries the existing offline/cached marks, and the `+` refuses on the existing
  `known` rule. No new failure mode.
- **No machine at all** (first run, disconnected): the switcher says so using the existing
  `connection`-aware wording from `ProjectSwitcher.tsx:177`, rather than claiming emptiness it
  cannot verify.
- **A worktree listing that has not arrived**: folders fold in as they appear. A project shows fewer
  folders, never a wrong one.

## Testing

| level | what |
|---|---|
| unit | `sidebar-tree.test.ts` — grouping by project vs folder, worktree folding, org-checkout folding, pin bands, empty states, a machine that vanishes |
| unit | loaders for `pinnedPlugins` / `pinnedProjects`, mirroring `sessionPins.test.ts` |
| unit | `session-list.test.ts` gains cases for `buckets`; every existing case must stay green untouched |
| component | `MachineSwitcher.test.tsx`, `SessionGroup.test.tsx`, `ProjectCard.test.tsx` |
| scenario | new registry entries: `sidebar-machine-switcher`, `sidebar-group-by-folder`, `sidebar-pinned-bands`, `sidebar-project-card` |
| e2e | switching machines; flipping `Group by`; pinning a project/plugin/session and seeing the band; the card's paths and `Edit project` |

Existing specs that assert the old shape — `scope-memory.spec.ts`, `session-pinning.spec.ts`,
`machine-session-horizon.spec.ts`, `off-roster-machine.spec.ts`, `chat-list-roster-size.spec.ts`,
`sidebar-panes.test.tsx` — are updated to the new one rather than deleted. `plugin-sidebar.spec.ts:8`
asserts a `Plugins` region renders **zero** times; that assertion is now wrong by design and is
replaced with one that asserts the *pinned* band appears only when a plugin is pinned.

Every new behaviour gets a test that fails without the change: break it, watch it go red, restore.

## Out of scope

- Daemon↔daemon links, or any protocol change. All three pin maps are client-local.
- Reviving the full plugin list retired by #643 — the band is a curated subset, not a browser.
- A user-editable folder→project override. Membership is what the daemon and relay already report.
