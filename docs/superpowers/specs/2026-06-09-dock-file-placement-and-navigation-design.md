# Dock file placement and tab navigation — design

Date: 2026-06-09
Component: desktop (`@cadre/client`), dock layer (`src/dock`)

## Problem

The desktop client's default layout has one dock (dockview group) for the
session and one for files. Two problems:

1. **Placement.** `openFile` always adds the file panel with
   `position: { direction: "right" }` and no reference, so each newly opened
   file splits a fresh group instead of reusing the existing files dock.
2. **Navigation.** There is no way to move back and forward through recently
   viewed tabs, the way JetBrains IDEs do.

## Goals (this iteration)

1. Files open in the most-recently-used **non-session** dock. If no non-session
   dock exists yet, split a new files dock from the session dock. The session
   dock never holds file tabs.
2. A tab-activation **history** spanning all tabs (session + files) that powers
   back/forward navigation.
3. Back/forward triggered by **keyboard shortcuts** with persisted defaults
   (`Alt+Left` / `Alt+Right`).

## Non-goals (designed for, deferred)

- The top-toolbar navigation **dropdown** (back/forward buttons + a clickable
  history list). The controller will expose `back()`, `forward()`,
  `canGoBack`, and `canGoForward` so this can be added later without rework.
- A **shortcut-editing UI**. Keybinding *values* live in persisted settings now,
  so a future editor only needs to edit those values.
- **Reopening a closed file** when navigating back to it. Closed tabs are pruned
  from history for now.

## Architecture (Approach A)

State lives in the `DockController` (in-memory, per `DockArea` mount). The
`DockHost` interface gains the minimum surface the controller needs; all
dockview-specific translation stays inside `dockviewHost()` in
`src/dock/panels.tsx`. Keybinding values live in the zustand store's persisted
settings. A keydown hook in `AppShell` dispatches to the controller.

### DockHost / AddPanelOpts extensions (`src/dock/host.ts`, `src/dock/panels.tsx`)

- `groupIdOf(panelId: string): string | undefined` — the group a panel lives in.
- `groupIds(): string[]` — ids of all current groups.
- `AddPanelOpts.position.referenceGroup?: string` — open a panel *within* an
  existing group; `dockviewHost()` maps it to dockview's
  `{ referenceGroup, direction: "within" }` by resolving the group id to the
  dockview group object.

`DockArea` subscribes to `api.onDidActivePanelChange` and forwards the active
panel id (or `undefined`) into `controller.recordActivation(panelId)`.

### Placement algorithm (`openFile` in `src/dock/controller.ts`)

```
openFile(sessionId, path):
  id = filePanelId(path)
  if getPanel(id) exists -> setActive(); return    // activation listener records it
  sessionGroup = groupIdOf(SESSION_PANEL_ID)
  existing = new Set(groupIds())
  target = first g in mruGroups where g != sessionGroup AND existing.has(g)
  if target -> addPanel(..., position: { referenceGroup: target })
  else       -> addPanel(..., position: { direction: "right" })   // split new files dock
  relabel()
```

`mruGroups: string[]` is held in the controller and reordered on every
`recordActivation` (active group, resolved via `groupIdOf`, moves to front;
unknown ids are prepended). The session group is always skipped, so files never
land in the session dock; when no non-session group exists, a new one is split.

### History (back/forward) (`src/dock/controller.ts`)

In-memory: `entries: string[]` (panel ids, oldest → newest) and `cursor: number`
(index of the current location; `-1` when empty).

- `recordActivation(id)`:
  - Ignore when `id` is `undefined` or equals `entries[cursor]` (no-op
    re-activation). Because `back()`/`forward()` activate `entries[cursor]`, the
    resulting activation always equals the current entry and is ignored here —
    this is the primary guard and is correct whether dockview fires the
    activation event synchronously or asynchronously.
  - The `navigating` flag is a secondary guard: if set, do not mutate history.
  - Otherwise: truncate `entries` after `cursor`, push `id`, set
    `cursor = entries.length - 1`.
- `back()`: if `cursor > 0`, decrement `cursor`, set `navigating`, `setActive`
  the target panel, clear `navigating`.
- `forward()`: if `cursor < entries.length - 1`, increment `cursor`, set
  `navigating`, `setActive`, clear `navigating`.
- `canGoBack` = `cursor > 0`; `canGoForward` = `cursor < entries.length - 1`.
- On panel removal (`closeTab` and dockview's `onDidRemovePanel`): remove every
  occurrence of that id from `entries` and clamp `cursor` to the new bounds.

History is intentionally **not** persisted (matches JetBrains, which does not
restore navigation history across restarts).

### Keyboard shortcuts

- Add `keybindings: { navBack: string; navForward: string }` to the store state
  and to `PersistedSettings` (`src/store/store.ts`). Defaults:
  `{ navBack: "Alt+ArrowLeft", navForward: "Alt+ArrowRight" }`.
- A `useKeybindings(dock)` hook (used in `AppShell`) attaches a `keydown`
  listener. It serializes the event to a combo string (modifier order:
  `Ctrl+Alt+Shift+Meta+<key>`), compares against the configured values, and on a
  match calls `preventDefault()` then `dock.back()` / `dock.forward()`.
- Combo serialization is a small pure helper (e.g. `eventToCombo(e)`) so it is
  unit-testable and reusable by the future editor.

## Data flow

```
user clicks tab ─► dockview onDidActivePanelChange ─► controller.recordActivation
                                                          │
                              ┌───────────────────────────┤
                              ▼                           ▼
                     reorder mruGroups            push to history (unless navigating)

user opens file  ─► controller.openFile ─► pick MRU non-session group / split ─► addPanel

keydown (Alt+←/→) ─► useKeybindings ─► dock.back()/forward() ─► setActive (navigating=true)
```

## Edge cases

- **Restored layout** (`fromJSON`): `mruGroups` rebuilds from subsequent
  activation events; history starts empty.
- **Closing the active file**: its id is pruned from history; `back()` then
  targets the previous surviving entry.
- **Group emptied/removed**: its id is pruned from `mruGroups` (stale ids are
  filtered by the `existing.has(g)` check during placement, and on removal).
- **Re-activating the current tab**: no history entry added.
- **Alt+Left/Right in the webview**: the hook calls `preventDefault()` to avoid
  any default webview history behavior.

## Testing (vitest, existing fake `DockHost`)

- Placement reuses the MRU non-session group when one exists.
- Placement splits a new files dock when only the session group exists.
- Opening an already-open file activates it without adding a group.
- `back()` / `forward()` move the cursor and re-activate the right panel, and do
  not themselves push history.
- Closing a panel prunes it from history and clamps the cursor.
- `eventToCombo` maps representative `KeyboardEvent`s to combo strings; the
  matcher routes `navBack` / `navForward` to the right action.

## Touched files

- `src/dock/host.ts` — interface additions.
- `src/dock/panels.tsx` — `dockviewHost()` implements `groupIdOf`, `groupIds`,
  and `referenceGroup` placement.
- `src/dock/controller.ts` — `mruGroups`, history, `recordActivation`, `back`,
  `forward`, `canGoBack`, `canGoForward`; revised `openFile` and `closeTab`.
- `src/components/DockArea.tsx` — wire `onDidActivePanelChange`.
- `src/store/store.ts` — `keybindings` state + persistence + defaults.
- `src/hooks/useKeybindings.ts` (new) — keydown dispatch + `eventToCombo`.
- `src/components/AppShell.tsx` — use `useKeybindings`.
