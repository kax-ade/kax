# Frameless window, auto-hide workspace rail, icon-button tooltips

Date: 2026-10-27. Status: approved in brainstorming, awaiting spec review.

## 1. Goal

The desktop app (`@cadre/client`, Tauri 2) loses the native title bar on Windows, macOS and Linux.
Window controls move into the app's own top rows, in one of two layouts:

- **Left** — macOS always; Linux when the desktop's button layout puts them on the left.
- **Right** — Windows always; Linux when the desktop's button layout puts them on the right.

Alongside it, and needed by it:

- The workspace rail (the 60px leftmost column) can be set to **auto-hide**, so on macOS the
  traffic lights can sit in the window's top-left corner.
- The buddy-mode session title stops filling its whole row, so there is always somewhere to drag.
- Every icon-only button gets a real tooltip.

The web build and the client running in a plain browser tab are unchanged.

## 2. Platform mechanics

| | Title bar | Controls |
|---|---|---|
| macOS | `titleBarStyle: "Overlay"`, `hiddenTitle: true`. Content runs to the top edge. | **Native** traffic lights, moved at runtime with `trafficLightPosition` to align with the row that hosts them (§4). |
| Windows | `decorations: false`. Tauri keeps the shadow and the resize border. | Drawn by the app: minimize, maximize/restore, close. Close hover is `#e81123` with white glyph. |
| Linux | `decorations: false`. | Drawn by the app. Side **and** which buttons are shown come from GTK's `gtk-decoration-layout` (e.g. GNOME's default `appmenu:close` → close only, on the right). Unreadable or empty → `:minimize,maximize,close` (right, all three). |

Windows 11 Snap Layouts (the flyout when hovering maximize) is **not** in scope. Win+Z and edge
snapping keep working. Restoring the flyout needs a `WM_NCHITTEST` hook answering `HTMAXBUTTON` for
our button's rectangle; it is a follow-up and the only Windows-specific native code this design
would need.

### 2.1 Rust side (`packages/client/src-tauri`)

- `tauri.conf.json`: the `main` window gains `decorations: false` (Windows/Linux). macOS takes the
  overlay style through a platform config override (`tauri.macos.conf.json`) so `decorations` stays
  `true` there.
- One command, `window_chrome`, returns `{ side: "left" | "right", buttons: ("minimize" |
  "maximize" | "close")[], native: boolean }`. `native` is `true` on macOS (the page draws nothing,
  only reserves space). On Linux it reads `gtk::Settings::default()`'s `gtk-decoration-layout`;
  the parser is a pure function with unit tests.
- One command, `set_traffic_light_inset(x, y)` (macOS only, no-op elsewhere), which the page calls
  whenever the host row moves (§4). Values are clamped to the window. Tauri 2.12 exposes
  `traffic_light_position` only on the window *builder*; tao has a runtime
  `set_traffic_light_inset`, but Tauri does not hand out the tao window. So the command moves the
  three `NSWindow standardWindowButton:` views itself on the main thread via `ns_window()` and the
  `objc2-app-kit` dependency the crate already has (feature `NSButton`/`NSView` added), re-applied
  on resize and fullscreen exit, which is what tao's own inset does.
- Capabilities (`capabilities/default.json`), `main` window only:
  `core:window:allow-start-dragging`, `allow-minimize`, `allow-toggle-maximize`, `allow-close`,
  `allow-is-maximized`. The description gains a paragraph saying why, in the style of the existing
  one. This also makes `QuickSetupHost`'s existing `data-tauri-drag-region` work; today it is inert
  because `core:default` grants no dragging.

### 2.2 Page side

A `windowChrome` module (`src/platform/windowChrome.ts`) is the only place that knows the above:

- Resolves `window_chrome` once at startup; outside Tauri it resolves to `{ side: "none" }`.
- Exposes `useWindowChrome()` → `{ side, buttons, native, maximized }`. `maximized` tracks
  `onResized` + `isMaximized()` so the middle button shows restore vs maximize.
- `AppShell` stamps `data-window-controls="left|right|none"` on its root; CSS reserves space from
  that attribute alone.
- `<WindowControls />` renders the drawn buttons (nothing when `native`), each with a `Tooltip`
  (Minimize / Maximize / Restore / Close).

`godot_play/native.m` converts coordinates through "the content view's titlebar area". The overlay
style changes that area's height on macOS, so the plan includes re-checking the Godot preview's
placement there.

## 3. Drag regions

Dragging uses an explicit `mousedown` handler (`startDragging()`), not the `data-tauri-drag-region`
attribute: the attribute only fires on the element itself, and the hosts below are VS Code nodes
whose children we do not own. The handler starts a drag only when the target is **inside a drag
host and not inside an interactive element** (button, input, tab, `[role=tab]`, `.action-item`,
anything `[data-no-drag]`). Double-click on the same area calls `toggleMaximize()` (macOS:
honours the system "double-click a title bar to" preference via the native overlay, so the page
does not handle it there).

Drag hosts:

1. The sidebar's first row (left layout only; beside the traffic lights).
2. The empty part of every editor group's tab strip (`.tabs-and-actions-container`), in workbench
   and buddy mode. VS Code's own double-click-to-open-untitled on that empty area is suppressed for
   the drag host.
3. In buddy mode, the empty part of the hoisted session header row.
4. The window's outer 6px gutter between panels.

**There is always a drag area.** Each strip keeps a reserved gap of at least **56px** that
nothing may shrink into:

- Tab strips: tabs already scroll horizontally; the tabs container gets a `max-width` of
  `calc(100% - 56px - <actions width>)` so the gap survives any number of tabs.
- Buddy session header: see §5.

## 4. Where the controls go

**Right layout.** The drawn buttons go at the right end of the **top-right-most** pane's top strip,
after its existing actions, full strip height (40px), 46px wide each:

- Workbench mode: the top-right editor group's tab strip.
- Buddy mode with the preview open: the preview group's tab strip.
- Buddy mode with only the chat: the chat's hoisted header row, after CHAT / Done / ◫ / ⋯.

Which group is top-right is decided from layout (largest `right`, then smallest `top`) on every
workbench layout pass, so it follows splits, closes and mode changes. Exactly one group hosts the
buttons at any time; the e2e suite asserts that.

**Left layout.** The traffic lights (macOS native; Linux drawn) go in the top row of the **leftmost
pane wide enough to hold them** — the rail never is (60px):

| Rail | Chat list | Host |
|---|---|---|
| pinned | shown | sidebar's first row; rail stays to its left |
| auto-hidden | shown | sidebar's first row — now the window's top-left corner |
| pinned | hidden | start of the leftmost editor group's tab strip |
| auto-hidden | hidden | start of the leftmost editor group's tab strip |

The host reserves a leading inset (macOS: 78px; Linux: the drawn buttons' width) and the page
calls `set_traffic_light_inset` with the host row's window coordinates after every layout pass
that moved it. The sidebar's first row exists only when the left layout is active; on the right
layout and in the browser the sidebar starts with the machine switcher as today.

## 5. Session title sizing (buddy mode)

`SessionHeader`'s rename `<input>` stops being `flex-1`. It is sized to its content
(`field-sizing: content`, with a hidden-mirror-span fallback for WebKitGTK builds that lack it),
`min-w-0`, `flex: 0 1 auto`, and truncates with an ellipsis when not focused. A spacer
(`flex: 1 1 0; min-width: 56px`, a drag host) follows it, before CHAT / Done / actions, which are
`flex-shrink: 0`. Result: short titles hug their text; long titles truncate first; the 56px gap
never goes. While editing, the field grows with what is typed up to the same limit.

Outside buddy mode (header rendered inline in the pane) the same sizing applies; the spacer is
just not a drag host there.

## 6. Auto-hide workspace rail

New persisted store field `workspaceRailAutoHide: boolean` (default `false`), persisted exactly as
`sessionSidebarHidden` is (strict `=== true` on load). Applies on every platform.

- **Pinned** (default): today's layout.
- **Auto-hidden**: the rail takes no layout width. A 6px hot zone runs down the window's left
  edge, starting below the traffic lights / their host row so reaching for them never reveals the
  rail. Pointer entering the zone reveals the rail as an **overlay**: absolutely positioned, same
  width and padding, `bg-card` at ~72% opacity with `backdrop-filter: blur(8px)`, a right-side
  shadow, sliding in over ~150ms. Nothing reflows. It hides 300ms after the pointer leaves it,
  and stays while a menu or dialog opened from it (ServerMenu, WorkspaceDialog) is open, or while
  focus is inside it. Keyboard focus moving into the rail reveals it too.
- Respects `prefers-reduced-motion` (no slide; instant show/hide).

### 6.1 Rail foot buttons

Order at the rail's foot: **rail button, chat-list button, Settings**. Both toggles stay on the
rail, so the revealed overlay carries them.

| Button | State | Icon (lucide) | Tooltip |
|---|---|---|---|
| Rail | pinned | `PinOff` | Auto-hide workspace rail (`<chord>`) |
| Rail | auto-hidden (seen on the overlay) | `Pin` | Keep workspace rail open (`<chord>`) |
| Chat list | shown | `PanelLeftClose` | Hide chat list (`<chord>`) |
| Chat list | hidden | `PanelLeftOpen` | Show chat list (`<chord>`) |

"Sidebar" is renamed **"chat list"** in these labels, the `toggleSidebar` keybinding's
description and their `zh-CN` twins, because with two collapsible columns "sidebar" no longer
says which. A new keybinding `toggleRailAutoHide` joins `KeyBindings` (default `Mod+Alt+B`),
editable in Keybindings settings. The chord in a tooltip is read from the live bindings, not
hard-coded. The existing focus rule (`sessionSidebarToggle.ts`: move focus off a column before it
hides) is extended to the rail.

With both collapsed nothing is lost: the rail is reachable through the hot zone and both chords.

## 7. Tooltips on every icon-only button

The repo's `Tooltip` (`components/ui/tooltip.tsx`, portal + Floating UI, #1079) is the only
tooltip. Every **icon-only** button in `packages/client/src` — a button whose accessible name comes
from `aria-label` and that renders no visible text — is wrapped in it, using its existing label
string (no new copy unless a button has no label at all, which is then also an a11y fix). A
`title=` attribute on such a button is removed when the `Tooltip` is added, so the browser does not
show a second label. Buttons with visible text are out of scope.

A guard test (vitest, DOM) renders the main scenarios from `scenarios/registry.tsx` and fails on
any `button` / `[role=button]` that has no text content, has an accessible name, and has no
`Tooltip` anchor around it. Known exceptions are an explicit allowlist with a reason each.

## 8. Testing

Each behaviour gets a test that fails without it (break it, watch it go red, restore).

- **Rust unit**: `gtk-decoration-layout` parser — `appmenu:close`, `close,minimize,maximize:`,
  `:minimize,maximize,close`, empty, garbage, `icon` / `spacer` tokens ignored.
- **Vitest**: `windowChrome` outside Tauri → `none`; `<WindowControls>` renders per `buttons`,
  restore/maximize swap on `maximized`; drag handler ignores interactive targets and starts on empty
  ones (mocked `startDragging`); rail auto-hide reveal/hide timing, menu-open hold, focus reveal,
  persistence strictness; tooltip labels and chord text for the four toggle states; the
  icon-button guard test.
- **Playwright e2e** (new small spec files, `describe.serial` where they touch persisted state), with
  a scenario that forces `data-window-controls` to `left` and to `right`:
  - exactly one control host, and it is the top-right group in workbench, buddy+preview and
    buddy-only layouts;
  - left host follows the §4 table across the four rail × chat-list states;
  - a strip with 40 open tabs and a buddy header with a 300-character title both keep a ≥56px drag
    gap (measured box);
  - a short buddy title's input is narrower than 50% of its row;
  - the auto-hidden rail takes 0 layout width, appears on hover of the hot zone, does not reflow
    the sidebar, and hides after leaving.
- **Screenshots**: new scenarios for both layouts in workbench and buddy mode, light and dark,
  and the rail overlay; reviewed before claiming done.
- **Manual on real windows**: Windows (this machine) — drag, double-click maximize, resize edges,
  shadow, close-red; macOS runner — traffic-light alignment in all four §4 states, Godot preview
  placement; Linux — GNOME default (close only) and a left-handed layout.

## 9. Out of scope

- Windows 11 Snap Layouts flyout (follow-up, §2).
- A user setting to override the detected side.
- Reaching workspace switching from the chat list when the rail is hidden (the hot zone covers it).
- Any change to the web build.
