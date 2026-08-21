# Chats surface rework and model advertisement

**Date:** 2026-08-21
**Status:** approved, ready to implement

Four UI changes to the machine/project surface, plus the one piece of machine-side plumbing the
fourth of them needs. Designed as one system and cut into six commits — a sequential seam, then
five tracks that touch disjoint files and run in parallel.

## 1. What is wrong today

**Unregistered folders appear as workspace projects.** `buildChatListModel`
(`packages/client/src/components/session-list.ts:589`) mints a `ProjectEntry` of
`kind: "inferred"` for any session group whose `cwd` no registered project or org checkout claims.
Those entries render in `ProjectSwitcher` with an "unregistered" badge
(`packages/client/src/components/ProjectSwitcher.tsx:229`) beside real workspace projects, in every
context including a relay workspace that has nothing to do with them.

**Machine groups cannot be collapsed.** `ChatList.tsx:131-194` renders every machine's sessions
unconditionally. A user with six machines scrolls past all of them.

**A folder can be reached only through a spawn.** There is no per-machine place to say "these are
the folders I work in on this machine". Registering one means either the project switcher's bare
text input (`AddProjectDialog.tsx:201`, no picker) or the "New path…" button buried inside the spawn
dialog.

**Creating a chat is a modal form.** `SpawnFlow.tsx` collects folder, vendor, interface and
worktree in a `Dialog`, spawns, and closes — leaving an empty session for the user to then type
into. Two steps where vendors' own desktop apps have one.

**Nothing enforces that a folder belongs to one project.** `ProjectRegistry::add`
(`crates/cadre-daemon-support/src/projects/registry.rs:57`) never scans for an existing path, and
`ProjectCheckout` has no unique index on `(machineId, path)` — verified against
`services/api/migrations/00003_public_baseline.sql:426-554`. The same directory can be a checkout
under two org projects simultaneously.

## 2. Decisions

| # | Decision | Why |
|---|---|---|
| D1 | A folder belongs to exactly one project. Adding a claimed folder prompts a confirm and **moves** it. | The user's rule. Two projects over one directory means two sets of worktrees and two histories over the same files. |
| D2 | Enforcement is client-side over *visible* claims, and says so. | The relay has no unique index and adding one is a migration outside this work. See §3.2 for the honest limit. |
| D3 | `inferred` entries are built only in a **local** context, never in a relay workspace. | A workspace shows its own projects. Consequence in §3.3. |
| D4 | ~~The composer strip is a **toolbar docked above the input** (mockup layout B).~~ **Superseded 2026-08-21 — see §3.6a.** | Reads as a required header for the message; leaves `TranscriptComposer`'s markup almost untouched. What it actually read as was a transcript that happened to be empty. |
| D5 | One draft per machine, shown as a placeholder row in Chats plus a panel. | Matches "temp saved per machine": one draft, one remembered set of selections. |
| D6 | Draft selections **and text** persist per machine, durably. | "Go back with the data not lost", taken literally. Also what makes a failed spawn non-destructive (§3.6). |
| D7 | Unset controls are styled **neutrally**; a disabled Send plus a one-line reason explains what is missing. | Matches `composerReason` (`SessionPanel.tsx:63`). A brand-new chat having nothing chosen is not an error state. |
| D8 | Folder picking uses `PathPicker`, never a native OS dialog. | Works identically for local and remote machines and in browser mode. A native dialog would need `dialog:allow-open`, reversing the rule in `src-tauri/capabilities/default.json` that the webview gets no filesystem permission (decision D1, 2026-08-08). |
| D9 | The worktree choice survives as a fourth control, shown only when the folder's VCS reports `isolation !== "none"`. | Preserves a capability `SpawnFlow` has today without widening the strip for non-git folders. |
| D10 | The interface (chat/terminal) choice is **dropped**. | `TERMINAL_CAPABLE_VENDORS` is empty under the Preview pty gate (`packages/protocol/src/binding.ts:136-155`), so the control has one selectable value. |
| D11 | Model lists are **advertised by the daemon**, with user-added ids configured through the GUI. | The user's choice over a hardcoded client table. §5. |
| D12 | Claude's list is harvested from the `initialize` response CADRE **already receives**, memoised, never probed eagerly. | Zero extra processes. The list is empty only until that machine's first claude session. |
| D13 | `AddProjectDialog` stays, and creates a project **with the chosen folder registered into it**, claim-checked. | The user's amendment. It also gains a Browse button. |

## 3. Design

### 3.1 `folderClaims.ts` — one question, one answer

A pure module, no React, no store access. It answers: *given a machine and a path, which project
already claims it?*

```ts
export type FolderClaim =
  | { kind: "free" }
  | { kind: "daemon"; project: ProjectInfo }
  | { kind: "org"; project: OrgProjectNode; checkout: OrgCheckoutInfo };

export function claimFor(
  machineId: string,
  path: string,
  sources: { projects: Iterable<ProjectInfo>; org: OrgTree | undefined },
): FolderClaim;
```

Paths compare through the existing `normalizePath` (`machine-overview.ts`), so
`C:\Repo` and `C:/repo/` are one folder. Both claim sources are read because either can exist
without the other: a daemon project with no checkout (local context) or a checkout whose
`daemonProjectId` is still `null` (registered on the relay, not yet on the machine).

### 3.2 Adding a folder — the one route

Every add — machine settings, the composer's `Add folder…`, `AddProjectDialog` — calls one
function:

1. `claimFor(...)`. `free` → add. Claimed by the target project → no-op, return the existing id.
2. Claimed by another project → a confirm dialog naming it, shaped like `ReconnectForPrivacyDialog`
   (`RelayOnlySwitch.tsx:212`).
3. On accept, release then acquire: `controller.deleteCheckout(checkoutId)` for an org claim,
   `project.remove(projectId)` for a daemon claim, then `addDaemonProject` and/or
   `createCheckout`.

Both release calls already exist on `Controller` (`controller.ts:1953` and the `project.remove`
command) and **neither has a UI caller today** — `deleteCheckout` is referenced only by test stubs.

**The limit, stated rather than discovered.** This enforces D1 over claims the viewer can see.
Two clients adding one path concurrently, or a claim inside a workspace the viewer cannot read,
still produces a duplicate. The UI converges on the next `org` event; it does not guarantee. A
real invariant needs a unique index on `ProjectCheckout(machineId, path)` and a check in
`ProjectRegistry::add`, both deliberately out of scope.

### 3.3 Workspace scoping

`buildChatListModel` gains one rule: build `inferred` entries only when the active context is
local. In a relay workspace, the project list is that workspace's projects.

**Consequence, accepted:** a mirrored session in an unregistered folder on a relay machine is not
listed in a relay workspace. It remains visible in the local context, and registering the folder
(§3.4) promotes it into the workspace. This is a visible change to Phase 2's read-only mirror when
viewed over a relay, and it is intended.

The inferred set is **still computed**, exposed as a selector, because §3.4's quick-add list is
exactly that set — including for relay machines, where it is offered as a candidate but never shown
as a project.

### 3.4 `MachineSettingsModal`

Shaped like `WorkspaceSettingsModal`, opened from a gear on the machine header. Two sections:

**Local folders** — registered folders on this machine (`state.projects` filtered by `machineId`),
each removable; a **Discovered** list, being the inferred set for this machine minus already
registered paths, each with a one-click Add; and **Browse…** opening `PathPicker` with
`select="directory"`. Every add goes through §3.2.

**Models** — advertised models per vendor, read-only and labelled with their source, plus
user-added ids written to the daemon (§5.3).

### 3.5 Collapsible machine groups

The chevron toggles; `aria-expanded` on the header button; the session `<ul>` renders conditionally.
The header keeps its session count while collapsed, so a collapsed machine still says something.
Collapsed machine ids join `PersistedSettings` (`store.ts:440`) beside `dockLayout`, written through
the existing `saveSettings(currentSettings(get))` one-liner. No cap: machine ids are bounded by
machines the user has, unlike the `cwd:` keys that forced `MAX_REMEMBERED_PROJECTS`.

### 3.6 Draft-first chat creation

`+` creates or focuses that machine's single draft. A placeholder row appears under the machine; its
panel renders an empty transcript body, the strip, and `TranscriptComposer`.

**The controls** (D4, as superseded by §3.6a): folder — registered folders plus `Add folder…`
which opens machine settings; provider; model; and worktree when the folder's VCS reports isolation
(D9). Send stays disabled with a one-line reason until folder, provider, model and some text all
exist.

**On send**, the existing `SpawnFlow.spawn()` sequence runs — `addDaemonProject` and/or
`createCheckout` where needed, then `spawnTo` — followed by one new step. The controller records
the text against the spawn `requestId`; the `session.lifecycle`/`created` handler
(`controller.ts:1154`), which already receives that `requestId`, flushes it through `sendInput`,
retires the draft, and replaces the placeholder row with the real session.

**A failed spawn leaves the draft and its text intact.** That is the reason for persisting text
(D6) rather than sending optimistically — the existing failure path already surfaces
`setSpawnFailure`, and the user's message must not be the thing that gets lost.

`SpawnFlow.tsx` is deleted. `ProjectActions.MachineSpawnButton` becomes a draft opener.

### 3.6a The new-chat surface (supersedes D4)

D4 put the four controls in a toolbar docked above a one-row input pinned to the bottom of the pane,
with an empty "New chat" blurb filling the space above it. It shipped, and it was wrong in a way the
mockup could not show: **the pane read as a conversation that happened to be empty**, not as a place
to start one. The controls sat at the far edge of the pane from the eye, and the surface's shape
carried no information about what it was for.

The replacement is the shape the Claude Code desktop app uses, and the decisions below were settled
with the user before it was built.

| # | Decision | Why |
|---|---|---|
| D4a | A dedicated **centred** new-chat surface: one line of prose, a composer card centred in the pane, the controls **inside** the card under the field. | The composer is the subject of the view, so it is in the middle of it. Nothing else on the surface competes for the centre. |
| D4b | **The machine is part of the folder picker.** One control, grouped by machine — machine headings, folders under them — rather than a separate machine control. | Removes a control from the row, and matches how the choice is actually made: nobody picks a machine and then wonders what is on it. |
| D4c | Drafts stay **per machine** (D5 unchanged); choosing a folder on another machine **migrates** this draft there — text, provider and model carried over, `runIn` dropped, the old tab closed and the new one opened. | A draft's `path` is only ever a path on its own machine, so the alternative to migrating is refusing. `runIn` is a worktree id, which names nothing on the next machine. |
| D4d | "Upload folders" is **attachments**: a paperclip on the composer, staged into the session's own working directory at Send. Not a second way to pick the working directory. | The working directory already has a control (D8, `PathPicker`). What was missing was sending a file *with the first message*, which the live composer has and the draft did not. |
| D4e | The paperclip is **disabled with a stated reason** when `run in` is a **new** worktree. | That directory is cut by the spawn and does not exist while the draft is being written, so there is nowhere to put the bytes and no path the message could name. The reason names the way out (pick an existing worktree) rather than only the obstacle. |
| D4f | **Recent folders as quick-start chips** below the composer, drawn from every session the store holds, intersected with the folders the picker offers. | The common case is starting another chat where you just were. The intersection is load-bearing: a session `cwd` can be a spawned worktree or an unregistered directory, and a chip setting `draft.path` to one of those would resolve to nothing. |

Everything D4 was load-bearing for survives: the resolution invariant (`folder`, `model` and `runIn`
resolved once and handed both to the controls and to `sendDraft`), the `finished` gate that tells
"not minted yet" from "retired", D5-D13, and the plain controlled `<textarea>` of D6.

**The migration order is the one hazard.** `setFinished(true)` must precede `discardDraft`, or the
mint effect — which fires on `draft === undefined && !finished` — re-mints an empty draft on the
machine the reader just left, while its pane is still mounted. `DraftPanel`'s `retire()` is that
pair, shared by the discard button and the migration so the sequence cannot be written twice and
drift. There is a test for it.

### 3.7 Draft state

```ts
interface DraftChat {
  machineId: string;
  path?: string;
  vendor?: Vendor;
  model?: string;
  runIn?: string;   // "worktree.new" | "worktree.existing:<id>", as SpawnFlow encodes it
  text?: string;    // capped; see below
}
```

Keyed by `machineId` in `PersistedSettings`. Text is capped at 8 KiB per draft and the map at 32
machines, because the settings document is rewritten whole on every `saveSettings` and an
unbounded paste would make every subsequent write pay for it.

## 4. The seam commit

Lands first, alone, with no behaviour change. It exists so the three tracks that each need one
machine-header affordance are not rewriting the same 45 lines of `ChatList.tsx:131-194`.

To be precise about what "disjoint" means in §6: tracks B, C and D all edit `MachineGroup.tsx`, but
each replaces the body of **one named slot** the seam already placed, in a different part of the
file. Those are mergeable hunks; three tracks each rewriting one 45-line block are not.

1. **Extract `MachineGroup.tsx`** from `ChatList.tsx`, with a header carrying three slots in fixed
   positions: a disclosure chevron on the left (rendered, always expanded), a settings gear on the
   right (rendered, opens nothing), and the existing add button (still opening `SpawnFlow`).
2. **`folderClaims.ts`** — §3.1, with tests. Consumed by tracks A and C.
3. **The `drafts` store slice** — §3.7's type plus getters/setters, no UI. Consumed by track D.
4. **`useAvailableModels(machineId)`** returning `[{ id: "default", label: "Default" }]`. Consumed
   by tracks C and D; filled by track E.

Track D can therefore build and merge before E lands: a strip offering only `Default` is honest
until the advertisement arrives.

## 5. Model advertisement

### 5.1 Claude — plumb what already arrives

`Session::initialize_result()` (`crates/cadre-claude-sdk/src/session.rs:875`) holds the
`initialize` response, whose `models[]` carries `value`, `resolvedModel`, `displayName`,
`description` and effort flags — a real recorded payload is at
`crates/cadre-claude-sdk/tests/fixtures/recorded/01-basic-turn.jsonl:4`. It is answered *before*
`system/init` (`wire.rs:247-255`) and works credential-free.

Today nothing outside the SDK crate reads it. Plumb it up to `AdapterAdvertisement`
(`crates/cadre-daemon/src/registry.rs:69`), memoised per `(vendor, executable stamp)` exactly as
`version.rs` memoises `--version`, refreshed whenever a claude session spawns. **No probe process
on any critical path.**

Note the vendor's own list uses `value: "default"` as its first entry, so §4's fallback id is the
vendor's own convention rather than an invention.

### 5.2 Codex and Gemini

Codex: implement `model/list`, which is in the app-server's `ClientRequest` union
(`crates/cadre-adapter/tests/fixtures/codex-schema/snapshot.json:649`) but is one of the 77 methods
CADRE does not model. Add its `MethodSpec` to `codex_app_server/contract.rs`.

Gemini: config-only. `gemini --acp` *does* answer `session/new` with `availableModels`, but
`agent-client-protocol` 2.0.0's `NewSessionResponse` has no field for it, so serde discards it
before CADRE can read it (`crates/cadre-acp/src/adapter.rs:503-526`). The fix is upstream; the spec
records the refusal rather than working around it.

### 5.3 Custom models

A `models` section in `~/.cadre/config.json` beside `mirror`, plus a daemon command to read and
write it. The command is required, not optional: that file is read once at startup
(`crates/cadred/src/paths.rs:99`), so a GUI edit would otherwise need a daemon restart, and a
machine reached only over the relay has no other route. The writer follows
`set_mirror_enabled`'s pattern (`paths.rs:155`) — patch one key of a parsed `Value`, refuse to
overwrite an unparseable file, publish by `rename`.

### 5.4 One tension, flagged

`crates/cadre-adapter/src/contract.rs:188-202` argues against advertisements that can disagree with
the running process, which is why `set_model` is deliberately not a `SessionCapability`. That rule
governs **capability gates**, where a boolean can contradict what a method actually does. A model
list is data, not a gate: a stale entry produces a vendor-side error on use, exactly as typing an
invalid id does today (measured in `session.rs:932-938` — claude accepts `no-such-model-xyz` and
fails only when a turn runs). The rule does not bind here, and this paragraph exists so a reviewer
does not have to work that out alone.

## 6. Tracks

Seam commit first. Then, on disjoint files:

| Track | Scope | Owns | Depends on |
|---|---|---|---|
| **A** | §3.2, §3.3, D13 | `session-list.ts`, `folderClaims.ts` consumers, `AddProjectDialog.tsx`, `ProjectSwitcher.tsx` | seam |
| **B** | §3.5 | the chevron slot in `MachineGroup.tsx`, `PersistedSettings` collapse field | seam |
| **C** | §3.4 | `MachineSettingsModal.tsx` + sections, the gear slot | seam |
| **D** | §3.6, §3.7 | draft panel + strip, the add slot, deletes `SpawnFlow.tsx` | seam |
| **E** | §5 | `crates/`, `packages/protocol`, `useAvailableModels` | seam |

## 7. Testing

Each track needs a test that fails without its change — break it, watch it go red, restore.

- **A** — unit: `claimFor` over each claim source and a normalization pair; `buildChatListModel`
  builds no `inferred` entry in a relay context and still builds them locally. e2e: adding a
  claimed folder confirms, and the folder moves.
- **B** — e2e: collapse a machine, reload, it is still collapsed. Must be
  `test.describe.serial` — it mutates persisted layout, and the suite runs `fullyParallel`.
- **C** — e2e: a discovered folder quick-adds and leaves the Discovered list; `PathPicker` opens
  from Browse.
- **D** — e2e: `+` opens a draft, Send is disabled until all controls are set, the typed text
  arrives as the session's first message. Unit: a failed spawn leaves the draft intact.
- **E** — Rust: the advertisement carries claude's models after a session spawns and is empty
  before; the codex `model/list` request against the recorded schema; the config writer round-trips
  and refuses an unparseable file. The codex conformance gate must stay green.

Full local surface is ~80s (`cargo test --workspace`, `pnpm test`, `pnpm --filter @cadre/client
test:e2e`). Note `CADRE_LIVE_RELAY=skip` or the sixteen `live_relay.rs` failures read as this
change breaking something.

**Parallel tracks must not run the e2e suite concurrently.** Playwright serves the client on a
fixed port, so two checkouts running it at once either fail to bind or — worse — silently test the
other checkout. e2e is run once per track at integration, sequentially, not inside the tracks.

## 8. Out of scope

- A unique index on `ProjectCheckout(machineId, path)` and a duplicate check in
  `ProjectRegistry::add` — the only way to make D1 a real invariant rather than a UI convention.
- Eager model probing at daemon start.
- An upstream `agent-client-protocol` fix for Gemini's `availableModels`.
- Restoring the terminal interface choice; it returns with the pty gate.
