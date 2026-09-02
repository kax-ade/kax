# Machine settings: General carries the folders, and detected folders move into a dialog

**Date:** 2026-09-02
**Status:** approved (requirements stated by the user; design decisions below are Claude's)

## Problem

The machine settings page (`packages/client/src/components/workspacePages/MachineSettingsPage.tsx`)
has five rail entries in the order General, View, Local folders, Providers (a group of three),
Permissions. Three things are wrong with how the folders half reads:

1. **Two rail entries for one idea.** "General" holds one field (the name); "Local folders" holds
   the substantive answer to "what is this machine". Every caller that opens the page lands on
   `folders`, which makes the first rail entry a place nobody arrives at.
2. **The Discovered list is on the page.** `LocalFoldersSection` renders every unclaimed folder any
   mirrored session ever ran in, capped at six with a "Show all N" toggle. On a machine with real
   history that is a wall of one-off directories between the registered list and Browse, and the
   cap/toggle is an admission that the list does not belong on the page.
3. **Browse titles itself with the machine id.** `PathPicker.tsx:266` renders
   `t("project.pathPicker.title", { machine: machineId })`, so the dialog says
   `Browse cmt9n1b3b0009a1aomsxfr570`.

## Requirements (as given)

1. Merge General and Local folders into one section, first in the rail.
2. Permissions second, Providers third.
3. Do not list discovered folders on the page; show registered folders only.
4. Two buttons: **Browse…** and **Select from detected…**.
5. Browse shows the machine's name, not its id.
6. "Select from detected" opens a modal listing the detected folders with search (filter), sort,
   and group — group by disk on Windows, by something sensible on Linux/macOS.

## Design

### Rail

```
General          ← name + own name + Local folders
Permissions
PROVIDERS
  Claude
  Codex
  Gemini
View
```

`MachineSettingsSection` becomes `"general" | "permissions" | "providers" | "view"`. The `"folders"`
value is **deleted**, not aliased: the route is in-memory, so there is nothing to stay compatible
with, and the three callers that opened `folders` (`MachineSection`, `MachineRowMenu`,
`DraftPanel`'s "Add folder…") open `general`. View is not mentioned in the requirements; it stays,
last, because it is the least-visited section and the requirements pin the other three positions.

`SECTIONS` in `MachineSettingsPage.tsx` is reordered; the `general` arm renders `GeneralSection`
followed by `LocalFoldersSection` under a rule. The two stay separate components — folding 350 lines
of folder logic into the rename component would make one file do two jobs — and the page is what
puts them on one screen.

### The General section

Unchanged name fields at the top. Below them, `LocalFoldersSection` rendered as a block:

```
─────────────────────────────────────────────
LOCAL FOLDERS
The folders you work in on Studio Workstation.

┌ cadre                              Remove ┐
│ C:/work/cadre                              │
└────────────────────────────────────────────┘

[ Browse… ]  [ Select from detected… ]
Register any folder on this machine — by browsing to it, or from the ones sessions have already run in.
```

- Registered rows are exactly today's rows (name, path, Remove).
- The Discovered `<section>`, `DISCOVERED_CAP`, `showAllDiscovered` and the "Show all/fewer" toggle
  are removed.
- **Select from detected…** is disabled when the machine is not writable (same gate as Browse) and
  when there is nothing detected; in the second case its `title` says so
  (`machine.folders.detectedNone`). A count is not shown in the label — the dialog is one click away
  and says how many.
- `notice` (already-registered / registered-root / failed) stays on the page as today. While the
  detected dialog is open the same string is also rendered inside the dialog, so an Add made from
  there is answered where the reader is looking.

### Browse shows the machine name

`PathPicker` gains an optional `machineName?: string` prop and, when it is absent, resolves one from
the store: `machines.get(machineId)?.name ?? machineNames[machineId] ?? machineId` — the same
three-tier rule `buildChatListModel.nameFor` uses. Resolving inside the picker rather than at each
caller fixes all four call sites (`LocalFoldersSection`, `AddProjectDialog`, `PreviewEmpty`, the
scenario) at once; `LocalFoldersSection` also passes the name it already holds, so the title is
right even before the roster arrives.

### The detected-folders dialog

New component `packages/client/src/components/machine/DetectedFoldersDialog.tsx`, a Radix `Dialog`
(`DialogContent` `max-w-2xl`), opened from the button and closed by Escape, the overlay, or **Done**.

```
┌ Detected folders on Studio Workstation ─────────────────────────── ┐
│ Sessions have run in these folders and nothing has claimed them.   │
│                                                                     │
│ [🔍 Filter by name or path         ]  Sort [Sessions ▾] Group [Drive ▾] │
│                                                                     │
│ C:                                                                  │
│  ┌ admin                 C:/Users/admin           6 sessions  [Add]┐│
│  └ wardrobeTest          C:/Users/admin/Docu…     2 sessions  [Add]┘│
│ D:                                                                  │
│  ┌ api                   D:/scratch/api           9 sessions  [Add]┐│
│  └ daodun-godot          D:/games/daodun-godot    4 sessions  [Add]┘│
│                                                                     │
│ 8 folders                                                  [Done]  │
└─────────────────────────────────────────────────────────────────────┘
```

**Rows.** Name, path, session count, last-used as `relativeTime(lastActiveAt)` (the chat list's own
"2m ago" formatter in `session-list.ts`), and a per-row **Add**. Add goes through the
parent's existing `add(path)` — the one-folder-one-project rule, the in-flight guard, and
`MoveFolderConfirm` all stay where they are. A row leaves the list when the store confirms the
project, exactly as it does today, so several folders can be added without reopening the dialog.
Multi-select with a single "Add N" was considered and rejected: each add can raise a move-confirm,
and sequencing several confirms inside one gesture is complexity the per-row button does not need.

**Filter.** One `Input`, autofocused, case-insensitive substring over `name` and the
slash-normalised `path`. Empty result shows `machine.folders.detectedNoMatch` naming the query.

**Sort** (`<Select>`): *Sessions* (default; busiest first, path tie-break — today's order), *Last
used* (newest first), *Name* (locale compare, path tie-break).

**Group** (`<Select>`): *None*, *Location* (default), *Parent folder*.

- *Location* is the disk when the platform has one: `C:` for `C:/Users/admin`, `\\server\share`
  for a UNC path. On POSIX it is the first path component (`/home`, `/tmp`, `/opt`), except that
  under the mount-point conventions `/Volumes/<x>` (macOS), `/mnt/<x>` and `/media/<x>` (Linux) the
  disk is the second component, so those group as `/Volumes/Data` rather than one undifferentiated
  `/Volumes`. This is the answer to "by what in linux/mac": the closest thing to a disk the path
  itself can tell you. A bare root groups under itself.
- *Parent folder* is the path minus its last component, which is the grouping that turns
  `C:/Users/admin/Documents/Unreal Projects/wardrobeTest` and its siblings into one heading.
- Groups are ordered by their key (locale compare) and each carries its count; the sort applies
  within a group.

The filter/sort/group logic is a pure module, `detectedFolders.ts`
(`locationOf`, `parentOf`, `arrangeDetected(folders, { query, sort, group })`), tested on its own.

**Neither sort nor group is persisted.** They reset each time the dialog opens; a stored preference
would be a `~/.cadre/gui` setting (see the config storage policy) for a control used a few times per
machine, which is not worth a schema field yet.

### Data: `DiscoveredFolder` gains `lastActiveAt`

`session-list.ts` builds `discovered` at the point where it holds each folder's sessions, the
transcripts map and `liveEventAt` — everything `lastActivityAt(session, …)` needs. The loop records
the newest such time per folder as `lastActiveAt: string` (ISO). No protocol change, no daemon
request; `session-list.test.ts` gains one case for it. Vendor per folder was considered for a
fourth grouping and left out: a folder with both `claude` and `codex` sessions belongs to two
groups, and the data does not yet justify choosing one.

### Strings

`machine.folders.*` (en + zh-CN):

- add `heading` ("Local folders"), `browseOrDetectHint`, `detected` ("Select from detected…"),
  `detectedNone` (title when disabled), `detectedTitle` ("Detected folders on {{machine}}"),
  `detectedLead`, `detectedNoMatch` ("Nothing detected matches “{{query}}”."), `filterAria`,
  `filterPlaceholder`, `sortAria`, `sortSessions`, `sortRecent`, `sortName`, `groupAria`,
  `groupNone`, `groupLocation`, `groupParent`, `groupCount_one/_other`, `lastUsed`, `done`,
  `folderCount_one/_other`.
- remove `discoveredHeading`, `discoveredLead`, `discoveredEmpty`, `discoveredShowAll`,
  `discoveredShowFewer`, `browseHint`, `lead`.
- `machine.settings.folders` ("Local folders") is removed from `settings` since it is no longer a
  rail label; the block heading uses `machine.folders.heading`.

`project.pathPicker.title` keeps its text; only the interpolated value changes.

### Tests

Unit (vitest):

- `detectedFolders.test.ts` — `locationOf` on Windows drive, UNC, POSIX first component, `/Volumes`,
  `/mnt`, bare root; `parentOf`; `arrangeDetected` filter/sort/group combinations including the
  within-group sort and group ordering.
- `MachineSettingsPage.test.tsx` — rail order is General, Permissions, Providers, View; `general`
  shows both the name field and the registered list; discovered paths are **not** in the page body;
  the detected button opens the dialog; filtering narrows it; Add from the dialog registers through
  the controller and the row leaves on the store event; the disabled state when nothing is detected;
  Browse title reads `Browse Studio`. Existing cases that clicked `register D:/scratch/api` open the
  dialog first.
- `readOnlySettings.test.tsx`, `machineAccessGate.test.tsx` — mount `general`; the detected button
  is disabled at read/none alongside Browse, and inside the dialog Add is disabled too.
- `session-list.test.ts` — `lastActiveAt` is the newest activity across a folder's sessions.
- `PathPicker` — resolves the name from the roster when no prop is given, falls back to the id.

E2E (Playwright):

- `machine-settings-view.spec.ts` — landing rail entry is **General** with `aria-current="page"`.
- `machine-access-icons.spec.ts` — the read-only page disables Browse and Select from detected.
- New `machine-settings-detected.spec.ts` (small, `fullyParallel`-safe) on a new scenario
  `machine-settings-detected` that renders the General section with the dialog already open over the
  nine-folder history: filter narrows to one row, Group=Drive shows `C:` and `D:` headings,
  Sort=Name reorders.

Scenarios (`registry.tsx`): `machine-settings-folders` → route `general` (title "General");
`machine-settings-folders-many` becomes `machine-settings-detected` (the dialog over the history);
the read-only/access scenarios move to `general`. The requirement-level check is the screenshot of
each, read before claiming done.

## Non-goals

- Persisting sort/group choices.
- Multi-select Add.
- Grouping by vendor.
- Changing what "detected" means (`registrableFolder`, the claim rules in `buildChatListModel`).
- Any change to the daemon or protocol.
