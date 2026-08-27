# A one-line machine title in the chat list

Status: approved 2026-08-28. Implements the sidebar half; the cross-machine folder picker it
sets up is deliberately a second spec (§9).

## 1. Why

A machine's block in the chat list is two rows of chrome above a list of one-line chats:

```
  ⌄  ● STUDIO WORKSTATION                  ⚙  +
     ⌨  [↓ Last response]  [📅 Last 7 days]
     • Fix the transport race          2m   ●
```

The second row exists because the first one ran out of width. `MachineSection`'s own comment says
so — *"that row is already six things wide and truncates the name first, so anything appended to it
competes with the one thing the reader came for"* — and it was the right call for what was on the
row then. It has since cost more than it saved: a machine with no sessions and no permission answer
draws one line, a machine with either draws two, so the sidebar's vertical rhythm depends on facts
the reader is not looking at, and two machines with one chat each occupy six rows.

The fix is not to shorten the second line but to stop needing one: three of the five things on
those two rows are words where a glyph would do, and two of them are controls that belong behind
the same `⋯` every chat row already has.

Target — every machine, every state, one line:

```
CHATS                                          +

  ⌄  ● STUDIO WORKSTATION              ⌂  ⌨   ⋯
     • Fix the transport race          2m   ●
     • Rerun the codex smoke test      9m   ●

  ›  ● TRAVEL LAPTOP                      👁 6 ⋯

  ⌄  ● OFFLINE LAB BOX                     ⊘   ⋯
```

`⌂` appears on at most one row: it marks the box the reader is sitting at, and
`useThisMachineId()` returns a single id (or nothing, in a local context, where the one machine is
already *named* "This machine").

## 2. The row

Left to right, one `<h3>`:

| Slot | What | Shrinks? |
|---|---|---|
| fold | `ChevronDown` / `ChevronRight` button | no |
| liveness | `MachineStatusDot` | no |
| name | `host.name` | **yes** — `min-w-0 flex-1 truncate` |
| this machine | `House`, `role="img"`, when `host.machineId === thisMachineId` | no |
| permission | `MachinePermissionIcon` — `⌨` write, `👁` read, `⊘` none | no |
| count | `host.sessions.length`, collapsed only | no |
| menu | `⋯` `MoreHorizontal` dropdown trigger — **or** the pending row's enrol `+` (§4) | no |

Removed from the row: the gear button, the `THIS MACHINE` text badge, the `NO ACCESS` text badge.
Removed entirely: the second line, and with it `MachineSessionViewControls`.

Order rationale — the two glyphs sit between the name and the count because they qualify *which
machine this is*, which is the existing rule the badges followed (`MachineSection.tsx:77-79`).
`⌂` precedes `⌨` because identity is the more stable fact: a machine is or is not the one you are
sitting at, whereas its permission can change under you, and putting the volatile glyph adjacent to
the menu that explains it keeps the moving parts together.

Both glyphs are non-interactive `role="img"` spans carrying `aria-label` + `title` — the pattern
`MachinePermissionIcon` already documents at `MachinePermissionIcon.tsx:64-72`. They therefore need
no 24px hit target, and the row's height is unchanged: the `⋯` replaces the gear one-for-one, and
`e2e/hit-targets.spec.ts`'s ≤28.5px assertion still holds.

### `⊘` turns red

Dropping the `NO ACCESS` badge would make `none` the quietest state on the row, when it is the one
most worth noticing. So `MachinePermissionIcon` gains a `none`-only destructive tint. Colour is not
the only carrier: `aria-label` and `title` still say *"You have no access to this machine"*, which
is what `e2e/machine-access-icons.spec.ts` already asserts on.

### `⌂`, not `Monitor`

`Monitor` is taken — `WorkspaceRail.tsx:2` uses it for a local workspace, one rail-width away.
`Laptop` sits badly beside `Keyboard` (two hardware silhouettes at 12px). `House` reads as
"your own box" and collides with nothing.

## 3. The `⋯` menu

```
┌────────────────────────┐
│ +  New chat here       │
├────────────────────────┤
│ ↓  SORT BY             │
│    ● Last response     │
│    ○ Date created      │
├────────────────────────┤
│ 📅 SHOW                │
│    ● Last 7 days       │
│    ○ Last month        │
│    ○ All time          │
├────────────────────────┤
│ ⚙  Machine settings    │
└────────────────────────┘
```

**Flat groups, not submenus** — changed during implementation, and it changes §6. Two reasons,
found in that order:

- A submenu keeps the *current* answer one hover away. That is the thing the second line gave for
  free, and §6 was written to accept losing it. Flat groups hand it back: opening the menu shows
  both answers marked, and changing one is a single click rather than two.
- Radix submenus proved undrivable under jsdom **inside the full sidebar**: the `SubContent`'s items
  received no React events at all — not `onSelect`, not a plain `onClick` — while the same component
  worked rendered alone, and the top-level items worked in both. Rather than hide two controls
  behind a seam that behaves differently under test than the rest of the menu, they are drawn where
  every other item is.

The cost is height: ten rows rather than five. Acceptable — it is a dropdown, not the row, and
height on the row is what this whole change bought.

A new `MachineRowMenu.tsx`, modelled on `SessionRowMenu` (`ChatList.tsx:496-567`) and reusing its
conventions verbatim: `aria-label` interpolating the machine name plus a generic `title`,
`DropdownMenuContent align="end"`, and `aria-disabled` + `aria-describedby` + `preventDefault()`
for an item that cannot act — never Radix's `disabled`, which removes the item from roving focus
and makes its own reason unreachable.

- **New chat here** — the body of today's `MachineSpawnButton` click handler: `setDraft` if absent,
  then `openDraftPane(machineId)`. Blocked with the existing `project.projectActions.newChatUnknown`
  sentence when `!host.known`, which is what that button does today.
- **Sort by** / **Show** — `DropdownMenuSub` + `DropdownMenuRadioGroup` bound to
  `useMachineSessionView(machineId)`. The hook, the store slice, `machineSessionWindowSpan` and the
  persistence are untouched; only the control changes. Each submenu trigger carries its current
  value right-aligned (§6).
- **Machine settings** — today's `MachineSettingsButton` body: mount `MachineSettingsModal` on
  select. The modal is mounted by the menu's owner rather than by the item, so it survives the menu
  closing.

Two divider groups, so the shape absorbs later items without a redesign: act-on-this-machine,
change-what-I-see, configure.

**The `⋯` is always visible**, unlike the session row's `opacity-0 group-hover:opacity-100`. It is
now the only route to the sorts, and the gear it replaces was always visible; hiding it would bury
a control that has never needed a hover to find.

## 4. The `+` on the CHATS row

Two mounts for one action, because "CHATS" has two renderers:

- **`ChatList`'s `<h2>`** (`ChatList.tsx:139-143`) — the scenario frame and browser mode. The
  heading becomes a flex row with the `+` at its end.
- **A VS Code view-title action** — the real workbench passes `heading={false}` because the view
  pane draws its own title (`workbench/views.tsx:167`). `MenuRegistry.appendMenuItem(MenuId.ViewTitle, …)`
  gated on `ContextKeyExpr.equals("view", CHAT_VIEW_ID)`, with the command in `CommandsRegistry`.
  `workbench/markdownPane.tsx:1262-1386` is the working precedent for both registries, including
  the dispose discipline: register only after the dynamic imports resolve, and bail if `disposed`
  flipped while they were in flight.

Both call one exported function so the behaviour cannot drift between them.

### Which machine it targets

This PR keeps the target implicit, in this order:

1. `useThisMachineId()`, if that machine is listed under the active project;
2. otherwise the only listed machine, if there is exactly one;
3. otherwise the first listed machine that is `known`, `online`, and passes
   `useMachineWritable(machineId)` (`MachinePermissionIcon.tsx:177`) — the same gate machine
   settings uses, so `checking` qualifies and `unknown` does not;
4. otherwise disabled, with a tooltip pointing at the per-machine **New chat here**.

Then `setDraft` + `openDraftPane`, and `DraftPanel`'s existing `fallbackPath`
(`DraftPanel.tsx:220-225`) preselects `lastFolders[machineId]` — the last folder used on that
machine — with no new state.

Case 4 is the honest end of an implicit target and the reason §9 exists. It is reachable today
(a project with two foreign machines and no local one), and the per-machine menu item covers it
without guessing.

### The pending row keeps its `+`

`AddThisMachineButton` (`AddThisMachine.tsx:19-63`) sits in the same slot but is not a spawn — it
enrols this box. It stays on the row, and the pending machine gets **no** `⋯`: a machine that is not
enrolled has no sessions to sort and no settings to open, so a menu there would be three dead
items. `MachineSection` therefore keeps a slot prop for this one caller.

## 5. Component-by-component

| File | Change |
|---|---|
| `MachineSection.tsx` | One `<h3>`. Drops the second line, `NoAccessBadge`, `ThisMachineBadge`, `MachineSessionViewControls`, `MachineSettingsButton`. Renders `ThisMachineIcon`, `MachinePermissionIcon`, `MachineRowMenu`. `addSlot` narrows to the pending row's enrol button. |
| `MachineRowMenu.tsx` | **New.** §3. |
| `ThisMachineBadge.tsx` | **Adds** `ThisMachineIcon`. Keeps `ThisMachineBadge`, `ROW_BADGE_CLASS` and `useThisMachineId` unchanged. |
| `MachinePermissionIcon.tsx` | `none` renders in the destructive colour. |
| `MachineRowMarks.tsx` | Unchanged. `NoAccessBadge` keeps its other caller. |
| `MachineSessionViewControls.tsx` | **Deleted.** Its two `Select`s become the two submenus; its i18n keys are reused. |
| `MachineSettingsButton.tsx` | **Deleted.** Its body moves into `MachineRowMenu`. |
| `ProjectActions.tsx` | `MachineSpawnButton` becomes `openNewChat(host)` — a function both the menu item and the CHATS `+` call. The `<button>` goes. |
| `ChatList.tsx` | `<h2>` gains the `+`. The `addSlot` ternary reduces to the pending branch. |
| `workbench/views.tsx` | Registers the view-title `+` alongside the existing view registration. |
| `workbench/chatsViewActions.ts` | **New.** The `MenuRegistry`/`CommandsRegistry` registration, mirroring `markdownPane.tsx`'s dispose discipline. |

**`ThisMachineBadge` and `NoAccessBadge` are not deleted.** Both have other callers with room for
words — the draft folder menu's machine heading (`draft/DraftControls.tsx:206`) and the workspace
machines list (`workspace/MachinesSection.tsx:95-96`) — and `ROW_BADGE_CLASS` backs
`SessionModeBadge.tsx:379`. Those two surfaces are out of scope; only the sidebar row swaps to
glyphs. The visual divergence is deliberate: a 287px sidebar row and a full-width settings list are
not the same width budget.

## 6. What this costs

**The current sort and horizon stop being readable without opening the menu.** That softens a
documented decision — `i18n/catalogs/en/session.ts` argues *"Labels rather than icons because the
value is the thing worth reading at a glance… a reader scanning the sidebar needs to know the list
is cut to a week, and a funnel glyph says only that some cut exists."*

The flat groups of §3 recover most of it: one click shows both answers, marked. What is genuinely
lost is the *permanent* display — a reader scanning the sidebar no longer sees "Last 7 days"
without asking. Accepted, for two reasons:

- The cut is default-on (`window: "7d"`, `machineSessionView.ts:35`), so the label was on screen
  for every machine on every visit and carried information on almost none of them.
- The case it genuinely rescued — the horizon hiding *everything* — is already rescued by a
  different control: `MachineSessions` renders *"No sessions in the last 7 days · Show all"* in the
  list itself (`ChatList.tsx`), which is nearer the confusion and fixes it in one click. That row
  stays.

What remains uncovered is the horizon hiding *some* sessions. Accepted: the sidebar is a navigation
surface, not a report of its own filters.

## 6a. Review findings applied

An independent pass (Codex, `gpt-5.6-sol`) raised five; one rejected, four fixed and each fenced by
a test that fails without the fix.

- **Rejected** — "the @-mention indicators are removed". A diff-base artefact: `origin/main` had
  moved four commits past the branch point, so a feature that landed *after* it read as a deletion.
  The change touches no mention code. Rebased since.
- **`newChatTarget` could target a synthetic machine.** Rules 1 and 2 did not test `known`, so a
  lone roster-less host — or one matching `thisMachineId` — became the `+`'s target, while that
  machine's own menu refuses `New chat here`. Both entry points now filter `known` and `pending` up
  front. Permission is still *not* tested in rules 1–2, deliberately and for the same
  don't-disagree reason: the per-machine menu offers a chat on a read-only machine too.
- **The action registry could lose an update.** Every publisher's cleanup cleared the slot
  unconditionally, so a chats list unmounting after its replacement had published would blank the
  toolbar `+` for the session, silently. `setNewChatAction` now returns a release that no-ops once
  somebody else owns the slot.
- **The CHATS `+`'s refusal was unreachable.** Native `disabled` takes it out of the focus order,
  leaving the reason hover-only. Now `aria-disabled` + `aria-describedby` with a guarded click —
  the rule the menu's blocked item already followed.
- **A caller could defeat the destructive tint.** `cn` is tailwind-merge, so `className` after `ink`
  meant any caller-supplied text colour would silently turn the `none` glyph grey. Order reversed.

## 7. i18n

Reused as-is: `sortActivity`, `sortCreated`, `window7d`, `window1m`, `windowAll`,
`machineSettingsTitle`, `machine.access.*`, and `project.projectActions.newChatAria` /
`newChatTitle` / `newChatUnknown` — all three already interpolate `{{machine}}`, which is exactly
what the menu item needs, so `e2e`'s `/^new chat on /` matchers survive the move from button to
menu item.

`session.chatList.thisMachineBadge` (`"this machine"`) becomes the icon's `aria-label` and `title`
rather than gaining a second key that would drift from it. Its name stops describing its renderer;
that is cheaper than two strings meaning one thing.

New keys, plus the zh-CN mirror in the same commit (`catalogs/zh-CN/session.ts`,
`catalogs/zh-CN/project.ts`):

| Key | English |
|---|---|
| `session.chatList.machineMenuAria` | `more actions for {{machine}}` |
| `session.chatList.machineMenuTitle` | `More actions` |
| `session.chatList.sortByLabel` | `Sort by` |
| `session.chatList.showLabel` | `Show` |
| `project.projectActions.newChatHere` | `New chat here` |
| `project.projectActions.newChatAnyAria` | `new chat` |
| `project.projectActions.newChatNoMachine` | `Add a machine to start a chat` |

`machineMenuAria` / `machineMenuTitle` deliberately mirror `sessionMenuAria` / `sessionMenuTitle`
word for word: the two menus are the same affordance at two levels, and a reader who has learned
one should not have to learn the other.

`sortByAria` / `displayAria` keep their wording and move onto the submenu triggers, so
`e2e/machine-session-horizon.spec.ts`'s accessible names survive the move.

## 8. Testing

New behaviour first, in the repo's usual order: break it, watch it go red, put it back.

**Unit** (`vitest` + `@testing-library/react`)

- `MachineRowMenu.test.tsx` — the four items render; **New chat here** calls `setDraft` +
  `openDraftPane`; it is `aria-disabled` with the unknown-machine reason when `!host.known`;
  each submenu's radio reflects `useMachineSessionView` and writes it back; **Machine settings**
  mounts the modal and the modal survives the menu closing.
- `MachineSection.test.tsx` — **new file**, and the one that pins the point of the change: the
  header is exactly one row in all four states (no permission + no sessions, permission + no
  sessions, sessions + no permission, both), and no element renders below the `<h3>` other than
  the `<ul>`.
- `MachinePermissionIcon.test.tsx` — extend: `none` carries the destructive class, `write`/`read`
  do not, and all three keep their `aria-label`.
- `ThisMachineBadge.test.tsx` — extend: `ThisMachineIcon` is a `role="img"` named *this machine*
  and carries a matching `title`.
- `sidebar-panes.test.tsx` — retarget the machine-header cases; the horizon suite
  (lines 808-888) moves from the two `Select`s to the two submenus.
- `machine/MachineSettingsModal.test.tsx:272-290` — the `MachineSettingsButton` describe becomes a
  menu-item case.

**Playwright** — three specs go red by construction and are rewritten, not patched:

- `hit-targets.spec.ts` locates the header as `h3:has(button[aria-label^='settings for'])` and
  requires exactly one settings button (lines 114-126). New locator: the `⋯` trigger. The
  ≤28.5px height assertion and the ≥24px target assertions stay, now over fold + `⋯`.
- `machine-session-horizon.spec.ts` drives the two `Select`s and asserts the whole second line
  disappears when folded (lines 88-96). Rewritten against the submenus; the fold assertion becomes
  "the header is one row folded and unfolded", which is stronger.
- `machine-access-icons.spec.ts` has a geometry test proving the glyph sits *between* its own
  heading and the next machine's (lines 31-47) — true only of a second line. It becomes "the glyph
  sits on its own heading's row", plus a case for the destructive tint on `none`.
- **New** `chats-new-chat.spec.ts` — the CHATS-row `+` opens a draft on this machine; it is
  disabled with its tooltip when no machine qualifies (§4 case 4). Small file on purpose: CI shards
  by file, and `test.describe.serial` if it touches stored view state.

**Screenshots** — `pnpm --filter @cadre/client screenshots` and read the PNGs before claiming the
row renders: `sidebar-default`, `machine-access-icons`, `machine-no-access`, `sidebar-this-machine`,
`sidebar-session-horizon`, and `zh-locale` for the zh-CN row. Scenario `machine-access-icons` is
the one that shows all three permission glyphs at once.

Note for the e2e run: `CADRE_TEST_BINARY` is safe here only if `find crates -name '*.rs' -newer
crates/target/debug/cadre.exe -not -path '*/target*' -print -quit` prints nothing. This change
touches no Rust, but pulling `main` invalidates the binary just as surely.

## 9. Out of scope — the next spec

The cross-machine folder picker. `+` on the CHATS row is machine-agnostic in intent but
machine-implicit in this PR (§4), and the honest version is the one already sketched:
**one folder list spanning every machine, grouped by machine heading, ordered this machine (its
last-used folder preselected) → the caller's own machines → other people's.**

Most of it exists and is deliberately switched off:

- `MachineFolderGroup[]` is plural-shaped (`draft/draftSpawn.ts:314`) and
  `encodeFolderValue(machineId, path)` already carries the machine (`draftSpawn.ts:333-348`), so no
  new value encoding is needed.
- `pickFolder(machineId, path)` already takes a machine and currently hard-rejects any other
  (`DraftPanel.tsx:363-370`); `groups` is a list of exactly one by construction
  (`DraftPanel.tsx:99-112`).
- `candidatePaths` already returns `Map<machineId, SpawnPathOption[]>` (`session-list.ts:629`).
- `useMachineOwnership` (`use-machine-ownership.ts:50`) is a working, tested, **unused** probe for
  "own" vs "other" — orphaned when the spawn dialog was deleted, and exactly the ordering key the
  third tier needs.

The one real obstacle is identity, and it is a decision rather than a gap: a draft *is* its machine
(`draft:<machineId>`, `workbench/draftPane.ts:30-35`, one draft per machine by design D5), and
cross-machine picking was removed in `c8775237` because it meant moving a draft between keys. That
spec has to choose between reviving the move and minting the draft only after the folder is chosen.
Nothing on the wire changes either way: `session.spawn` already carries `machineId` plus a `target`
the daemon resolves to a cwd (`packages/protocol/src/commands.ts:31-76`).
