# Frameless Window Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement `docs/superpowers/specs/2026-10-27-frameless-window-design.md`: the desktop
window loses its native title bar and draws window controls into the app's own top rows. Alongside
that: the rail can auto-hide, the chat-list toggle moves out of the rail, the session title sizes to
its text, and every icon-only button gets a tooltip.

**Architecture:**
- Rust (`packages/client/src-tauri`) reports the window-chrome layout and moves the macOS traffic
  lights.
- One page module, `platform/windowChrome.ts`, owns that state.
- A DOM decorator, `workbench/windowChromeSlots.ts`, lends slot nodes inside VS Code's editor-group
  title strips. React portals the controls, drag spacers and the chat-list toggle into those slots,
  the same pattern `panes.tsx` already uses for the buddy header.

**Tech Stack:** Tauri 2.12 (Rust; objc2-app-kit on macOS, gtk 0.18 on Linux), React 19, zustand,
VS Code workbench (`@codingame/monaco-vscode-api` 36), vitest, Playwright.

## Deviations from the spec, decided while planning

1. **§3.3 and the host-group minimum width.** Instead of raising a pane's `minimumWidth` (file
   editors are VS Code's, so their minimum cannot be raised), the **host strip's `.editor-actions`
   becomes `flex: 0 1 auto; min-width: 0; overflow: hidden`**. In a narrow host, the group's own
   actions are clipped first. The spacer (56) plus the controls (≤138) is 194px, which is under VS
   Code's 220px group minimum (`DEFAULT_EDITOR_MIN_DIMENSIONS`), so the gap and the controls always
   survive. The spec is updated to match in Task 11.
2. **Re-applying the traffic-light inset on macOS.** Re-applying uses Tauri's `on_window_event`
   (`Resized`, `ScaleFactorChanged`, `Focused`) instead of NSNotification observers. Leaving
   fullscreen and a display change both arrive as `Resized` or `ScaleFactorChanged`.
3. **Test seam.** The seam is the `?windowChrome=` query parameter (`right`, `left`, `both`,
   `mac`), honoured only outside Tauri, with no global function. `gotoScenario(page, id, { query })`
   already passes it through.

## File map

| File | Responsibility |
|---|---|
| `src-tauri/src/window_chrome.rs` (new) | `gtk-decoration-layout` parser, `window_chrome` command, `set_traffic_light_inset` command, macOS inset re-apply, Linux settings watch |
| `src-tauri/src/main.rs` | register the commands, run setup, wire `on_window_event` |
| `src-tauri/tauri.conf.json`, `src-tauri/tauri.macos.conf.json` (new) | undecorated window, min size, overlay title bar on macOS |
| `src-tauri/capabilities/default.json` | window permissions |
| `src-tauri/Cargo.toml` | `NSButton`/`NSView`/`NSUserDefaults` features; `gtk` on Linux |
| `src/platform/windowChrome.ts` (new) | chrome state store, Tauri resolution, query-param seam, maximize/fullscreen tracking, `useWindowChrome` |
| `src/components/chrome/DragSpacer.tsx` (new) | the drag-the-window spacer |
| `src/components/chrome/WindowControls.tsx` (new) | the drawn minimize/maximize/close buttons |
| `src/components/chrome/ChatListToggle.tsx` (new) | the one chat-list toggle |
| `src/components/chrome/ChromeSlots.tsx` (new) | React side of the strip slots: portals per group |
| `src/workbench/windowChromeSlots.ts` (new) | DOM side: picks host groups and lends lead/spacer/controls slots in every group's strip |
| `src/components/WorkspaceRail.tsx` | pin button, foot reorder, auto-hide overlay, hot zone, `inert` |
| `src/components/MachineSwitcher.tsx` | `leading` slot for the chat-list toggle |
| `src/components/AppShell.tsx` | chrome attributes, sidebar head row, rail auto-hide wiring, `ChromeSlots` |
| `src/components/sessionSidebarToggle.ts` | focus rules for both toggles |
| `src/components/SessionHeader.tsx` | content-sized title plus header spacer |
| `src/store/store.ts` | `workspaceRailAutoHide`, `toggleRailAutoHide` binding |
| `src/hooks/useKeybindings.ts`, `components/settings/KeybindingsSettings.tsx` | new chord |
| `src/i18n/catalogs/{en,zh-CN}/*.ts` | "chat list" wording, new strings |
| `src/components/ui/tooltip.tsx` | `data-tooltip-anchor`, disabled triggers |
| `src/styles.css` | strip flex rules, slot styles, rail overlay |
| `src/components/iconButtonTooltips.test.ts` (new) | static guard |
| `src/scenarios/registry.tsx` | `railAutoHide` scenario option plus new scenarios |
| `e2e/window-chrome-*.spec.ts`, `e2e/rail-auto-hide.spec.ts`, `e2e/icon-button-tooltips.spec.ts` (new) | e2e |

---

### Task 1: Rust: layout parser, commands, config, capabilities

**Files:** create `src-tauri/src/window_chrome.rs`; modify `main.rs`, `Cargo.toml`,
`tauri.conf.json`, `capabilities/default.json`; create `tauri.macos.conf.json`.

- [ ] **Step 1: Write the failing parser tests**, in `window_chrome.rs` under `#[cfg(test)]`:

```rust
#[test] fn gnome_default_is_close_on_the_right() {
    assert_eq!(parse_layout("appmenu:close"), Layout { left: vec![], right: vec![Button::Close] });
}
#[test] fn mac_like_layout_is_left() {
    assert_eq!(parse_layout("close,minimize,maximize:"), Layout { left: vec![Button::Close, Button::Minimize, Button::Maximize], right: vec![] });
}
#[test] fn both_sides() {
    assert_eq!(parse_layout("close:maximize"), Layout { left: vec![Button::Close], right: vec![Button::Maximize] });
}
#[test] fn windows_like() {
    assert_eq!(parse_layout(":minimize,maximize,close"), Layout::fallback());
}
#[test] fn empty_or_garbage_falls_back() {
    for raw in ["", "   ", "nonsense", "icon:menu", ":"] { assert_eq!(parse_layout(raw), Layout::fallback(), "{raw:?}"); }
}
#[test] fn decorations_spacers_and_duplicates_are_dropped() {
    assert_eq!(parse_layout("icon,spacer,close,close:minimize,appmenu"), Layout { left: vec![Button::Close], right: vec![Button::Minimize] });
}
```

- [ ] **Step 2:** Run `cd packages/client/src-tauri && cargo test window_chrome`. Expected: compile
  failure (missing module).
- [ ] **Step 3: Implement.** `Button` (serde `lowercase`); `Layout { left, right }` with
  `fallback() = { left: [], right: [Minimize, Maximize, Close] }`; `parse_layout(&str) -> Layout`,
  which splits at the first `:`, keeps only the three names, and dedups across both sides; a layout
  with no buttons → fallback. `ChromeInfo { left, right, native, double_click }` with serde
  `camelCase`. Then:
  - `#[tauri::command] fn window_chrome(state) -> ChromeInfo`, reading a `Mutex<ChromeInfo>` held in
    managed state.
  - `pub fn init(app: &AppHandle)`, called in `setup()`:
    - **macOS**: `{left:[Close,Minimize,Maximize], right:[], native:true, double_click:
      read AppleActionOnDoubleClick}`.
    - **Windows**: `{left:[], right:[Min,Max,Close], native:false, double_click:"maximize"}`.
    - **Linux**: reads `gtk::Settings::default()` → `gtk_decoration_layout()`, and registers
      `connect_gtk_decoration_layout_notify`, which updates the state and `emit`s
      `window-chrome-changed`.
  - `#[tauri::command] fn set_traffic_light_inset(window: WebviewWindow, x: f64, y: f64)`. On macOS
    it stores `(x, y)` in managed state and calls `apply_inset` on the main thread; elsewhere it is a
    no-op.
  - `pub fn reapply(window: &Window)`, called from `on_window_event` for `Resized`,
    `ScaleFactorChanged` and `Focused(true)`.
  - macOS `apply_inset`, copied from tao 0.37.1 `view.rs:inset_traffic_lights`:
    - set the titlebar container's height to `close.height + y_top`, where
      `y_top = y - close.height / 2`;
    - lay out the three buttons at `x + i * spacing`.
- [ ] **Step 4: Config.**
  - `tauri.conf.json` window: `"decorations": false, "minWidth": 800, "minHeight": 500`.
  - New `tauri.macos.conf.json`:
    `{"app":{"windows":[{"label":"main","title":"Gear Cadre","width":1100,"height":720,"minWidth":800,"minHeight":500,"dragDropEnabled":false,"decorations":true,"titleBarStyle":"Overlay","hiddenTitle":true}]}}`.
    Arrays replace rather than merge under JSON merge-patch, so the whole window object is repeated.
  - Capabilities: add `core:window:allow-start-dragging`, `core:window:allow-minimize`,
    `core:window:allow-toggle-maximize`, `core:window:allow-close`, `core:window:allow-is-maximized`,
    `core:window:allow-is-fullscreen`, and a description paragraph.
- [ ] **Step 5: Cargo.**
  - `objc2-app-kit` features: add `NSButton`, `NSView`, `NSControl`.
  - `objc2-foundation`: add `NSUserDefaults`.
  - New `[target.'cfg(target_os = "linux")'.dependencies] gtk = "0.18"`. It is already in the lock
    through tauri; check that `cargo tree` shows one `gtk` version.
- [ ] **Step 6:** `cargo test` in `src-tauri` should pass, then run
  `cargo clippy --all-targets -- -D warnings`.
- [ ] **Step 7:** Commit `feat(desktop): report window-chrome layout and move the traffic lights`.

### Task 2: `windowChrome.ts`

**Files:** create `src/platform/windowChrome.ts` and `windowChrome.test.ts`.

The API:

```ts
export type ChromeButton = "minimize" | "maximize" | "close";
export interface WindowChrome {
  active: boolean;
  left: ChromeButton[];
  right: ChromeButton[];
  native: boolean;
  doubleClick: "maximize" | "minimize" | "none";
  maximized: boolean;
  fullscreen: boolean;
}
export const INACTIVE: WindowChrome;
export function chromeFromQuery(search: string): WindowChrome | undefined; // right|left|both|mac
export function startWindowChrome(): () => void;   // resolves once; idempotent
export function useWindowChrome(): WindowChrome;
export function windowActions(): { minimize(): void; toggleMaximize(): void; close(): void; startDragging(): void };
```

- The store is a tiny `subscribe`/`getSnapshot` object read through `useSyncExternalStore`.
- Inside Tauri (`"__TAURI_INTERNALS__" in window`) it does the following:
  - `invoke("window_chrome")`;
  - `listen("window-chrome-changed")`;
  - `getCurrentWindow().onResized` → `refreshState()`, which issues `seq = ++counter`, awaits
    `isMaximized()` and `isFullscreen()`, and applies only if `seq === counter`.
- Outside Tauri: `chromeFromQuery(location.search)`, else `INACTIVE`. `windowActions()` are no-ops
  when not in Tauri.

Tests:
- [ ] Outside Tauri with no query → `active: false`.
- [ ] `chromeFromQuery("?windowChrome=right")` → right `[minimize, maximize, close]`, `native:
  false`; `"mac"` → left, `native: true`; `"both"` → `left [close]`, `right [minimize, maximize]`;
  an unknown value → `undefined`.
- [ ] With a mocked `@tauri-apps/api/core` `invoke` and `@tauri-apps/api/event` `listen`
  (`vi.mock`): the resolved value is applied, and a `window-chrome-changed` payload replaces it.
- [ ] Stale maximize: two refreshes whose promises resolve out of order end with the **later**
  value.
- [ ] Run `pnpm exec vitest run src/platform/windowChrome.test.ts`, red then green. Commit
  `feat(desktop): track window-chrome state in the page`.

### Task 3: `DragSpacer` and `WindowControls`

**Files:** create `src/components/chrome/DragSpacer.tsx`, `WindowControls.tsx` and their tests.

```tsx
export function DragSpacer({ className, drag = true }: { className?: string; drag?: boolean }) {
  const chrome = useWindowChrome();
  const live = drag && chrome.active;
  return <div data-drag-spacer={live ? "" : undefined} aria-hidden className={cn("min-w-14 flex-[1_0_56px] self-stretch", className)}
    onMouseDown={live ? (e) => onSpacerMouseDown(e, chrome.doubleClick) : undefined} />;
}
export function onSpacerMouseDown(e: React.MouseEvent, doubleClick: WindowChrome["doubleClick"]) {
  if (e.button !== 0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.target !== e.currentTarget) return;
  e.stopPropagation(); e.preventDefault();
  const w = windowActions();
  if (e.detail === 2) { if (doubleClick === "maximize") w.toggleMaximize(); else if (doubleClick === "minimize") w.minimize(); return; }
  w.startDragging();
}
```

`WindowControls({ side })` renders the side's list in order. Each button is a 46×full-height button
wrapped in `Tooltip` (labels from `common.window.{minimize,maximize,restore,close}`). It uses lucide
`Minus`/`Square`/`Copy`/`X`; Restore is `Copy` rotated 180° (the familiar overlapping squares). The
close button has hover `bg-[#e81123] text-white`. It renders `null` when `native` or when the list is
empty.

Tests:
- [ ] Spacer: a primary mousedown on the spacer calls `startDragging`; a right button, a modifier,
  or a child target does not; `detail: 2` calls `toggleMaximize` / `minimize` / nothing per setting.
  Inactive → no `data-drag-spacer` and no call.
- [ ] Controls: right list order; Maximize swaps to Restore when `maximized`; `native` → nothing.
- [ ] Commit `feat(desktop): drag spacer and drawn window controls`.

### Task 4: Store, keybinding, strings

**Files:** `src/store/store.ts`, `src/hooks/useKeybindings.ts`,
`src/components/settings/KeybindingsSettings.tsx`, the i18n catalogs, and the tests next to them.

- [ ] Failing tests in `store.test.ts`:
  - `workspaceRailAutoHide` defaults to `false`;
  - it persists as `true` only for a literal `true`;
  - `setWorkspaceRailAutoHide` saves;
  - `keybindings.toggleRailAutoHide` defaults to `Ctrl+Alt+b` (`Meta+Alt+b` on Mac).
- [ ] Implement it by mirroring each `sessionSidebarHidden` site (interface, persisted interface,
  default, load at the `=== true` line, `currentSettings`, initial, setter) and each `toggleSidebar`
  binding site (the `KeyBindings` interface, the default, `pick`).
- [ ] `useKeybindings`: add an `onToggleRailAutoHide` callback, with a test mirroring the existing
  `toggleSidebar` test.
- [ ] `KeybindingsSettings`: add the row `{ key: "toggleRailAutoHide", labelKey:
  "settings.keybindings.toggleRailAutoHide" }`.
- [ ] Strings, en and zh-CN:
  - `project.workspaceRail.{hideSidebar*,showSidebar*}` now say chat list ("Hide chat list" /
    "隐藏会话列表", …);
  - new `project.workspaceRail.{autoHideRail,keepRailOpen}{Aria,Title}`;
  - `settings.keybindings.toggleSidebar` = "Hide or show the chat list";
  - new `toggleRailAutoHide`;
  - new `common.window.*`.
- [ ] Run the store, keybinding and i18n parity tests. Commit
  `feat(desktop): persist rail auto-hide and add its chord`.

### Task 5: Chat-list toggle moves out of the rail

**Files:** create `src/components/chrome/ChatListToggle.tsx`; modify `MachineSwitcher.tsx`,
`WorkspaceRail.tsx`, `sessionSidebarToggle.ts` and their tests.

- `ChatListToggle({ placement: "sidebar" | "strip" })`:
  - icon `PanelLeftClose` when the list is shown, `PanelLeftOpen` when hidden;
  - `Tooltip` label `t(hidden ? showSidebarTitle : hideSidebarTitle)` + ` (${describeCombo(binding)})`;
  - carries `data-session-sidebar-toggle={placement}`;
  - calls `toggleSessionSidebar(store)`.
- `MachineSwitcherView` gains `leading?: ReactNode`, rendered first in its `flex` row. `MachineSwitcher`
  passes `<ChatListToggle placement="sidebar" />`.
- `toggleSessionSidebar`:
  - on hide, if focus is inside the frame, wait one `requestAnimationFrame` and then focus
    `[data-session-sidebar-toggle=strip]`, or the composer `textarea` if absent;
  - on show, if focus is on the strip toggle, focus `[data-session-sidebar-toggle=sidebar]` after a
    frame.
- `WorkspaceRail`: remove the chat-list button.
- Tests:
  - [ ] `MachineSwitcher` renders the leading toggle before the trigger;
  - [ ] clicking it hides the list;
  - [ ] the `sessionSidebarToggle` focus tests are updated (the existing test file is
    `sessionSidebarToggle.test.ts`, if present; otherwise the WorkspaceRail tests that covered
    focus);
  - [ ] the rail no longer has a "Hide chat list" button.
- [ ] Commit `feat(desktop): move the chat-list toggle beside the machine selector`.

### Task 6: Rail auto-hide

**Files:** `WorkspaceRail.tsx`, `AppShell.tsx`, `styles.css`, `WorkspaceRail.test.tsx`.

- **Foot:** pin button, then Settings.
  - The pin button uses `PinOff` while pinned and `Pin` while auto-hidden.
  - Its tooltip reads `autoHideRailTitle` / `keepRailOpenTitle` plus the chord.
  - It toggles `setWorkspaceRailAutoHide`.
- **`AppShell`** renders `<RailHost>`:
  - pinned: today's `<div className="flex shrink-0 overflow-hidden rounded-lg"><WorkspaceRail/></div>`;
  - auto-hidden:
    - a hot zone `div[data-rail-hot-zone]` (`absolute left-0 w-1.5`, `top` = the left host row's
      bottom, 40px when there is a head row and else the shell padding, `bottom-0`, `z-30`);
    - the overlay `div[data-rail-overlay][data-open]`:
      - `absolute left-1.5`, top as above, `bottom-1.5`, `z-30`;
      - `rounded-lg bg-card/72 backdrop-blur-[8px] shadow-[4px_0_18px_rgb(0_0_0/0.18)]`;
      - the transition is `translate-x-[calc(-100%-6px)]` → `translate-x-0` over 150ms ease-out,
        with `motion-reduce:transition-none`;
      - `inert` when closed.
- **Reveal logic**, a hook `useRailReveal()` returning `{ open, onZoneEnter, onRailEnter,
  onRailLeave, hold, release }`:
  - entering the zone or the rail → open;
  - leaving the rail → a 300ms timer, and then close unless `holds > 0` or focus is inside;
  - Escape with focus inside → close and move focus to the composer;
  - window `blur` with no hold → close.
  - `ServerMenu` / `WorkspaceDialog` get the hold through a `RailHoldContext`, calling `hold()` on
    open and `release()` on close.
- The parent's `p-1.5` row keeps its padding. The overlay is positioned against the shell row, so
  it needs `relative` on that row.
- Tests (vitest, fake timers):
  - [ ] the overlay is closed by default;
  - [ ] `pointerenter` on the zone opens it;
  - [ ] `pointerleave` and then 299ms → still open, 300ms → closed;
  - [ ] a hold blocks closing;
  - [ ] focus inside blocks closing;
  - [ ] Escape closes it;
  - [ ] `inert` when closed;
  - [ ] the pin toggles the store, and the icon and label change.
- [ ] Commit `feat(desktop): auto-hide workspace rail with a hover reveal`.

### Task 7: Strip slots in the workbench

**Files:** create `src/workbench/windowChromeSlots.ts` (and its test), `ChromeSlots.tsx`; modify
`AppShell.tsx` and `styles.css`.

The DOM side, `windowChromeSlots.ts`:

```ts
export interface StripSlots { group: HTMLElement; lead: HTMLElement; spacer: HTMLElement | undefined; controls: HTMLElement | undefined }
export interface Placement { leftmost?: HTMLElement; topRight?: HTMLElement }
export function pickHosts(groups: { el: HTMLElement; rect: DOMRect }[]): Placement; // leftmost: min left, then min top; topRight: max right, then min top
export function ensureSlots(group: HTMLElement, opts: { lead: boolean; controls: boolean; spacer: boolean }): StripSlots | undefined;
export function watchStrips(root: HTMLElement, onChange: () => void): () => void; // MutationObserver(childList, subtree) + ResizeObserver(root), coalesced per rAF
```

- `ensureSlots` finds `:scope > .title .tabs-and-actions-container`. It creates or reuses
  `div.cadre-strip-lead` (order -1, first child), `div.cadre-strip-spacer` (inserted before
  `.editor-actions`) and `div.cadre-strip-controls` (order 10, last), and removes the ones not
  wanted. Every placement is a no-op when the node is already in place, so the mutation observer
  cannot loop.
- The spacer is skipped in a group that holds `.cadre-session-titlebar`, because the header carries
  its own (Task 8).

The React side, `ChromeSlots.tsx`, which `AppShell` mounts beside `PortalOutlet`, only when
`!setup`:
- On each `watchStrips` change it lists `.part.editor .editor-group-container`, calls `pickHosts`,
  and then `ensureSlots` for each group with:
  - `lead` = group is the leftmost **and** (the chat list is hidden **or** the left controls need a
    strip host);
  - `controls` = group is the top-right **and** `chrome.right.length > 0`;
  - `spacer` = `chrome.active`.
- It renders portals:
  - into the lead: `<LeftControlsHost/>` when the left controls belong in the strip, plus
    `<ChatListToggle placement="strip"/>` when the list is hidden;
  - into the spacer slot: `<DragSpacer/>`;
  - into the controls slot: `<WindowControls side="right"/>`.
- It sets `data-window-controls-host` on the top-right group (for e2e).

The left host:
- `LeftControlsHost` renders `<WindowControls side="left"/>` (drawn on Linux) or a `78px` spacer
  (macOS native, `0` in fullscreen).
- When the chat list is shown, `AppShell` renders a `SidebarHead` row (`h-10 flex items-center`)
  above `MachineSwitcher`, holding `LeftControlsHost` and a `DragSpacer`. It is rendered only when
  `chrome.left.length > 0`.
- After layout, `useLayoutEffect` measures the host's rect and calls
  `invoke("set_traffic_light_inset", { x: rect.left + 12, y: rect.top + rect.height / 2 })` on macOS
  only (`chrome.native`), when the values change.

CSS, gated on `.cadre-strip-spacer`'s presence, so it changes nothing in the browser:
- `.tabs-and-actions-container > .monaco-scrollable-element:has(.tabs-container)` gets
  `flex: 0 1 auto; min-width: 0;` while the group carries `.cadre-strip-spacer`;
- the spacer slot is `display: flex; flex: 1 0 56px`;
- `.editor-actions` in the controls host is `flex: 0 1 auto; min-width: 0; overflow: hidden`;
- the lead and controls slots are `display: flex; align-items: stretch; flex: none`.

Tests:
- [ ] `pickHosts` covers a single group, side by side, stacked (buddy narrow: the preview on top),
  and a 2×2 grid.
- [ ] `ensureSlots` is idempotent: run it twice and no mutation records on the second call.
- [ ] `ensureSlots` removes slots that are no longer wanted.
- [ ] Commit `feat(desktop): lend editor strips a lead, a drag spacer and window controls`.

### Task 8: Session title sizing

**Files:** `SessionHeader.tsx`, its test, `styles.css`.

- The input loses `flex-1`. It gets `field-sizing-content` when `CSS.supports("field-sizing",
  "content")`; otherwise a `size` attribute equal to `Math.max(1, value.length)`, a simple
  character-count fallback measured once by an `inline-grid` mirror span in the same cell. When not
  focused it gets `text-overflow: ellipsis`.
- `max-w-full`, `flex: 0 1 auto`.
- After the worktree ref span and before the worktree action buttons: `<DragSpacer
  drag={inBuddyStrip} />`, where `inBuddyStrip` is read from context. `SessionPanel` already knows
  whether the header is hoisted (`titleBarSlot`), so it is passed as a prop `hoisted`.
- Actions, the summary toggle, more, presence and close get `shrink-0`.
- `.cadre-session-titlebar > *` drops `flex: 1 1 auto` → `flex: 1 1 auto` stays on the row, and the
  input is not stretched.
- Tests:
  - [ ] the input has no `flex-1` class;
  - [ ] a spacer exists between the title and the first action;
  - [ ] with `hoisted` and chrome active, the spacer is `data-drag-spacer`.
- [ ] Commit `fix(desktop): size the session title to its text and keep a drag gap`.

### Task 9: Tooltips on icon-only buttons

**Files:** `ui/tooltip.tsx` (and its test); create `src/components/iconButtonTooltips.test.ts`; then
the components the guard names.

- `Tooltip`:
  - the span gets `data-tooltip-anchor=""`;
  - when a child is a disabled button (`aria-disabled` or `disabled`), the span keeps pointer events
    and the CSS `[data-tooltip-anchor] > :disabled { pointer-events: none }` passes hover to the
    span.
  - Test: a disabled button's tooltip opens on span hover.
- The static guard. It reads every `src/**/*.tsx` that is not a test and not under `ui/` or
  `scenarios/`, using the TypeScript compiler API (`typescript` is a devDependency). For each JSX
  element named `button`, `Button`, `DropdownMenuTrigger` or `PopoverTrigger` that has an
  `aria-label` attribute and **no JSX text children** (only elements or expressions that are icon
  components), it fails unless:
  - an ancestor JSX element is `Tooltip`; or
  - the element has `asChild` and its parent is `Tooltip`; or
  - the file plus the label key is in `ALLOWLIST` with a reason.

  The output is a list of `file:line label`.
- Run it and fix every hit. Wrap each in `<Tooltip label={sameString}>`, delete `title=` (its text,
  when it differed, becomes the tooltip label), and keep `aria-label`.
- [ ] Commit `feat(desktop): give every icon-only button a tooltip`, as several commits if large.

### Task 10: Scenarios, e2e, screenshots

**Files:** `src/scenarios/registry.tsx` (the `workbenchScenario` options get `railAutoHide?: boolean`,
applied with `store.getState().setWorkspaceRailAutoHide(true)`) and new e2e specs.

Add new scenarios (or reuse existing ones with `query`):
- `workbench-shell` and `buddy-split` / `buddy-session-only` with `?windowChrome=right|mac`;
- `workbench-rail-auto-hide` (`railAutoHide: true`);
- `buddy-long-title`, a 300-character title, reusing `longChatTitle` in buddy;
- `workbench-many-tabs`, 40 open files: `openFile` × N, or the existing many-tabs fixture if one
  exists.

New specs, each small, with `describe.serial` where they touch persisted state:

1. `e2e/window-chrome-right.spec.ts`:
   - exactly one `.cadre-strip-controls:not(:empty)`, inside the top-right group, in workbench,
     buddy-split @1900 (side by side), buddy-split @1280 (stacked: the top group), and
     buddy-session-only;
   - the close button is the last child.
2. `e2e/window-chrome-left.spec.ts` (`mac`), the four §4 states:
   - list shown → `[data-sidebar-head]` exists and the strip lead is empty of controls;
   - list hidden → the leftmost group's lead holds the 78px host and the strip toggle;
   - rail auto-hidden → `[data-sidebar-head]`'s left equals the shell's left padding.
3. `e2e/window-chrome-drag-gap.spec.ts`:
   - many tabs and a long buddy title: `elementFromPoint` at the spacer's centre is the spacer, and
     its width is ≥ 56;
   - short title: the input's width is < 50% of the row;
   - in the browser without `?windowChrome`: no `[data-drag-spacer]`.
4. `e2e/rail-auto-hide.spec.ts`:
   - rail width 0;
   - hovering the zone shows the overlay without moving `[data-session-sidebar]`'s box;
   - the overlay's top is ≥ the head row's bottom;
   - leaving hides it;
   - the pin docks it.
5. `e2e/chat-list-toggle.spec.ts`:
   - exactly one `[data-session-sidebar-toggle]` in each state;
   - hidden + buddy → it is left of the session title input;
   - hidden + workbench → left of the first tab;
   - split → only in the leftmost group.
6. `e2e/icon-button-tooltips.spec.ts`: on `workbench-shell` and `buddy-split`, every visible button
   with no text content and an `aria-label` has a `[data-tooltip-anchor]` ancestor.

Then:
- [ ] Add screenshot scenarios to the screenshots list. Run `pnpm --filter @cadre/client screenshots`
  and Read the PNGs.
- [ ] Run each new spec red against a stubbed `ChromeSlots` (return `null`), then green.
- [ ] Commit `test(desktop): e2e for frameless chrome, rail auto-hide and tooltips`.

### Task 11: Docs, full verification, review, PR, merge

- [ ] Update the spec §3.3 and the §2.1 inset re-apply text to match the deviations above; update
  `docs/user-guide.md` (window controls, rail auto-hide, chat-list toggle, chords) and
  `docs/known-limitations.md` (no Snap Layouts flyout).
- [ ] Run `pnpm lint`, `pnpm lint:rust` and `pnpm test`; `cd packages/client/src-tauri && cargo
  test`; and `pnpm --filter @cadre/client test:e2e`.
- [ ] The dev pair: build `cadre` in the worktree, restart the dev client and daemon from this
  worktree (after checking `activeSessions`), and look at the real frameless window on Windows.
- [ ] Codex review of the diff, then triage, fix and re-verify.
- [ ] Open the PR, describing the review route. Merge with `gh pr merge` once it is `MERGEABLE`, and
  watch main CI.
