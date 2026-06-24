# Settings / Preferences Modal — Design

**Date:** 2026-06-24
**Component:** `desktop` (`@cadre/client`)
**Status:** Approved (brainstorm) — ready for implementation plan

## 1. Goal

Give CADRE a conventional desktop **Settings/Preferences** surface. A `⚙ Settings`
entry pinned to the **bottom-left of the sidebar** (Claude/Codex pattern) opens a
centered modal with a **left section rail** and a content pane. The first and
primary content is **Appearance**, which absorbs today's inline theme + font
controls. Three more sections ship in the same pass: **Connection**,
**Keybindings**, **About**.

This replaces the original "top menu bar with dropdowns" idea — the user chose the
bottom-left + modal layout after reviewing mockups.

## 2. Non-goals / scope guardrails

- **No protocol, daemon, or transport changes.** Every control binds to a store
  action that already exists.
- **Relay enrollment + machine roster stay in the existing top-bar Relay button.**
  Connection settings does *not* duplicate the join/invite flow.
- **ShareDialog / SpawnFlow are not migrated** to the new Modal primitive; they keep
  their current floating-panel pattern. (Future cleanup, out of scope.)
- **Font list stays the curated `AVAILABLE_FONTS`** — no system-font enumeration.
- No new persisted settings keys beyond what the store already persists.

## 3. Current state (what we're moving)

- Theme/font UI lives in `ThemeControls.tsx`, rendered inline inside `ConnectionBar.tsx`.
- Store (`store/store.ts`) already holds and persists everything we need:
  - Appearance: `themeId`/`setThemeId`, `themeMode`/`setThemeMode`, `fonts`/`setFonts`,
    `availableThemes`; `exportTheme(theme)` from `theme/tauriThemes.ts`.
  - Connection: `daemonUrl`/`setDaemonUrl`, `name`/`setName`, `relayUser`/`setRelayUser`
    (with `relayOnly`), read-only `connection` + `transportMode`.
  - Keybindings: `keybindings`/`setKeybindings`, `DEFAULT_KEYBINDINGS`
    (`{ navBack, navForward }`), `eventToCombo` in `hooks/useKeybindings.ts`.
- Sidebar (`WorkspaceSidebar.tsx`) is currently a single scrollable `w-72` column with
  no pinned footer.

## 4. Architecture

### 4.1 Modal primitive — `components/Modal.tsx` (new, reusable)

The codebase has no modal/dialog primitive (existing dialogs are inline floating
panels). Add a small one:

- Renders via React portal into `document.body`.
- Dimmed full-screen backdrop (`bg-black/40` or theme overlay); clicking the backdrop
  calls `onClose`.
- `Esc` key closes (window keydown listener, active only while open).
- Root element: `role="dialog"`, `aria-modal="true"`, `aria-label` from a `title` prop.
- Renders `children` inside a centered card (`bg-card`, `border-border`, rounded,
  shadow). Card click does not propagate to backdrop.
- Props: `{ open: boolean; title: string; onClose: () => void; children: ReactNode }`.
  Renders `null` when `!open`.
- Keep focus handling minimal: focus the card on open; do not implement a full focus
  trap (YAGNI for this pass).

### 4.2 `components/SettingsModal.tsx` (new)

- Props: `{ open: boolean; onClose: () => void }`.
- Local state `section: "appearance" | "connection" | "keybindings" | "about"`,
  default `"appearance"`. (Reset to default each time it opens.)
- Layout inside `<Modal>`: a left rail (~150px, `border-r`) listing the four sections
  as buttons with a selected/hover style mirroring existing sidebar idioms
  (`bg-accent`/`bg-primary` selected), and a content pane (`flex-1`, padded,
  `overflow-y-auto`, sensible min size ~`w-[560px] h-[360px]`).
- Header row in the pane: section title + an `×` close button.
- Renders the active section component.

### 4.3 Section components (new, one file each under `components/settings/`)

- `AppearanceSettings.tsx` — theme `<select>` (`setThemeId`), Light/Dark/System
  segmented buttons (`setThemeMode`), three font `<select>`s for display/body/mono
  (`setFonts`), and the **Export theme** button (calls `exportTheme(active)`, wrapped
  in `.catch(() => {})` exactly as today; it is Tauri-only and no-ops in browser/test).
  This is the existing `ThemeControls` content re-laid-out vertically with labels.
- `ConnectionSettings.tsx` —
  - **Daemon URL**: text input bound to `daemonUrl` via `setDaemonUrl`. Show a small
    muted hint "Changes apply on next connect." when `connection === "connected"`.
  - **Display name**: text input bound to `name` via `setName`.
  - **Relay-only** checkbox shown only when `relayUser` is set
    (`setRelayUser({ ...relayUser, relayOnly })`), labeled "Relay-only (hide IP from
    peers)".
  - Read-only summary line: connection state + transport label
    (Direct/Relay/P2P, mirroring `ConnectionBar`'s logic).
- `KeybindingsSettings.tsx` — a row per binding (`navBack` → "Navigate back",
  `navForward` → "Navigate forward"). Each shows the current combo and a button that,
  while "listening", captures the next `keydown` via `eventToCombo` and writes through
  `setKeybindings`. A **Reset to defaults** button restores `DEFAULT_KEYBINDINGS`.
- `AboutSettings.tsx` — app name "CADRE", **version** (await `getVersion()` from
  `@tauri-apps/api/app` when `isTauri()`, else `"dev"`; load in `useEffect`,
  hold in local state), one-line description, and a compact read-only
  connection/transport summary. Optionally a static link to the project repo.

### 4.4 Wiring

- `AppShell.tsx` owns `const [settingsOpen, setSettingsOpen] = useState(false)` and
  renders `<SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />`
  at the shell level (modal portals to body, so placement is cosmetic).
- `WorkspaceSidebar` gains an `onOpenSettings: () => void` prop and a pinned footer.
  Restructure its outer element to `flex w-72 flex-col`; move the current scrollable
  content (workspace selector, projects, `children`) into an inner
  `flex-1 overflow-y-auto` wrapper; add a footer `<button>` ("⚙ Settings",
  full-width, left-aligned, `border-t`) that calls `onOpenSettings`.
- `ConnectionBar.tsx`: remove the `<ThemeControls />` usage (and its import). Everything
  else stays.
- `ThemeControls.tsx`: delete after its content is absorbed into `AppearanceSettings`
  (no other importers — verify with a search before deleting).

## 5. Data flow

All controls are thin views over the Zustand store via `useSessionState`. Writes go
through existing setters, which already persist to `localStorage` (`cadre.settings`)
and (for theme/fonts) drive `theme/bootstrap.ts` live. No new persistence, no new
store fields, no new actions. The modal holds only ephemeral UI state (`open`,
`section`, per-row "listening" flags).

## 6. Error handling

- `exportTheme` rejects outside Tauri → swallowed with `.catch(() => {})` (current
  behavior); no user-facing error in this pass.
- `getVersion()` unavailable outside Tauri → fall back to `"dev"`; never throws to render.
- Keybinding capture: ignore pure modifier-only keydowns (e.g. lone `Shift`) so a combo
  always includes a non-modifier key; `Esc` while listening cancels capture instead of
  binding.

## 7. Testing

Per CLAUDE.md GUI workflow (must see it render before claiming it works):

- **Scenarios** (`src/scenarios/registry.tsx`): add `settings-appearance`,
  `settings-connection`, `settings-keybindings`, `settings-about`, each rendering the
  app (or `SettingsModal`) open on that section, using `createScenarioContext` so theme
  and a representative connected/relay state can be seeded.
- **Screenshots**: `pnpm --filter @cadre/client screenshots`; review PNGs in
  `packages/client/screenshots/` for each section.
- **E2E** (`pnpm --filter @cadre/client test:e2e`): an interaction test that opens
  Settings from the sidebar footer, switches sections, and changes the theme mode,
  asserting the rail selection + a control reflects the change.
- **Unit**: existing `vitest` suite must stay green; add focused tests if a section has
  non-trivial logic (keybinding capture combo formatting, version fallback).

## 8. Files

**New**
- `packages/client/src/components/Modal.tsx`
- `packages/client/src/components/SettingsModal.tsx`
- `packages/client/src/components/settings/AppearanceSettings.tsx`
- `packages/client/src/components/settings/ConnectionSettings.tsx`
- `packages/client/src/components/settings/KeybindingsSettings.tsx`
- `packages/client/src/components/settings/AboutSettings.tsx`

**Modified**
- `packages/client/src/components/AppShell.tsx` (own modal open-state; render modal)
- `packages/client/src/components/WorkspaceSidebar.tsx` (flex column + pinned ⚙ footer; `onOpenSettings` prop)
- `packages/client/src/components/ConnectionBar.tsx` (drop `ThemeControls`)
- `packages/client/src/scenarios/registry.tsx` (four new scenarios)

**Deleted**
- `packages/client/src/components/ThemeControls.tsx` (content absorbed into Appearance; confirm no other importers first)

## 9. Open questions

None outstanding. User decisions captured: sectioned modal; Export theme stays inside
Appearance; all four sections implemented; proceed autonomously ("auto mode").
