# Frameless window, auto-hide workspace rail, icon-button tooltips

Date: 2026-10-27. Status: approved in brainstorming; revised after one Codex review pass (§10).

## 1. Goal

The desktop app (`@cadre/client`, Tauri 2.12) loses the native title bar on Windows, macOS and
Linux. Window controls move into the app's own top rows, on the left, the right, or (Linux only)
both:

- **Left**: macOS always; Linux when the desktop's button layout puts them there.
- **Right**: Windows always; Linux when the desktop's button layout puts them there.

Three changes ride along. The first is needed by the frameless window, and the other two were asked
for in the same brainstorm:

- The workspace rail (the 60px leftmost column) can be set to **auto-hide**, which lets the macOS
  traffic lights sit in the window's top-left corner.
- The session title stops filling its whole row.
- Every icon-only button gets a real tooltip.

**What reaches the browser.** The frameless window itself does not. Window controls, drag areas, the
reserved control space, and the Rust commands are all inactive outside Tauri (§2.2). The other
three changes are ordinary UI and **do** apply in the browser and in the web build, deliberately:
the rail can auto-hide, titles size to their text, and buttons get tooltips there too.

## 2. Platform mechanics

| | Title bar | Controls |
|---|---|---|
| macOS | `titleBarStyle: "Overlay"`, `hiddenTitle: true`, via `tauri.macos.conf.json`, so `decorations` stays `true`. Content runs to the top edge. | **Native** traffic lights, moved at runtime (§2.1) into the row that hosts them (§4). |
| Windows | `decorations: false`. Tauri 2 keeps the DWM shadow (`shadow` defaults to `true`) and tao's resize hit-testing for undecorated windows (`undecorated_resize`). Both come with the framework and are not reimplemented here. | Drawn by the app: minimize, maximize/restore, close. Close hover is `#e81123` with a white glyph. |
| Linux | `decorations: false` (tao keeps an inner resize border for undecorated GTK windows). | Drawn by the app, laid out per `gtk-decoration-layout` (§2.1). |

**Linux layout source.** `gtk-decoration-layout` is the setting GTK client-side-decorated apps
follow. GNOME sets it directly, and KDE's `kde-gtk-config` and Xfce's settings daemon mirror their
own button order into it. On a desktop that does not, the value is GTK's default. If it is
unreadable, empty, or names no recognised button, the layout is `:minimize,maximize,close`. That
choice is documented as best-effort, not as the window manager's policy.

**Out of scope on Windows:** the Windows 11 Snap Layouts flyout. Win+Z and edge snapping keep
working. Bringing the flyout back needs a `WM_NCHITTEST` subclass that answers `HTMAXBUTTON` over our
button. That is a follow-up, and this design adds no Windows-specific native code.

**Fullscreen.** On macOS the system hides the traffic lights in fullscreen, so the page drops the
leading inset (§4) while `isFullscreen()` is true. The app offers no fullscreen on Windows or Linux,
so the drawn controls stay visible.

### 2.1 Rust side (`packages/client/src-tauri`)

- `tauri.conf.json`: the `main` window gains `decorations: false` and `minWidth: 800`,
  `minHeight: 500`. The width is the rail (60) + sidebar minimum (240) + the controls-host
  minimum (§3.3) + gutters, rounded up. `tauri.macos.conf.json` overrides `decorations: true`,
  `titleBarStyle: "Overlay"`, `hiddenTitle: true`.
- Command `window_chrome` → `{ left: Button[], right: Button[], native: boolean, doubleClick:
  "maximize" | "minimize" | "none" }`, where `Button = "minimize" | "maximize" | "close"`, in order.
  - **macOS**: `left: ["close","minimize","maximize"]`, `right: []`, `native: true` (the page
    reserves space and draws nothing). `doubleClick` comes from `NSUserDefaults`
    `AppleActionOnDoubleClick` (`Maximize` → `maximize`, which macOS calls zoom; `Minimize` →
    `minimize`; `None` → `none`). Missing → `maximize`.
  - **Windows**: `left: []`, `right: ["minimize","maximize","close"]`, `native: false`,
    `doubleClick: "maximize"`.
  - **Linux**: parsed from `gtk-decoration-layout`. The string is split at `:` into a left list and
    a right list, and the parser keeps only the three button names, in order. `icon`, `menu`,
    `appmenu`, `spacer` and unknown tokens are dropped, and so are duplicates. This parser is a pure
    function with unit tests. `gtk::Settings` is main-thread-bound, so the value is read once in
    `setup()` (which runs on the main thread). A `connect_notify_local("gtk-decoration-layout")`
    handler re-reads it and emits a `window-chrome-changed` event carrying the new value, so a
    change at runtime takes effect without a restart. `doubleClick: "maximize"`.
- Command `set_traffic_light_inset(x: f64, y: f64)`: macOS only, a no-op elsewhere. The arguments
  are CSS px measured from the window's top-left: `x` is the left edge of the first button, and `y`
  is the vertical centre line of the host row. The command:
  - converts them to AppKit points (1:1 at the webview's zoom of 1);
  - flips `y` against the title-bar container's height;
  - lays out the three `standardWindowButton:` views at `x`, `x + 20`, `x + 40`, vertically centred
    on `y`;
  - runs on the main thread through `run_on_main_thread`.

  This follows tao's own `set_traffic_light_inset` algorithm, which Tauri 2.12 does not expose at
  runtime; `traffic_light_position` exists only on the builder. AppKit can lay the buttons out again
  itself, so the Rust side also re-applies the last inset on `NSWindowDidResizeNotification`,
  `DidEndLiveResize`, `DidExitFullScreen` and `DidChangeBackingProperties`. The page sends a new
  inset whenever the host row moves (§4). This adds the `NSButton` and `NSView` features to the
  existing `objc2-app-kit` dependency.
- Capabilities (`capabilities/default.json`), `main` window only:
  - `core:window:allow-start-dragging`
  - `allow-minimize`
  - `allow-toggle-maximize`
  - `allow-close`
  - `allow-is-maximized`
  - `allow-is-fullscreen`
  - `core:event:allow-listen` (for `window-chrome-changed`; already in `core:default`, so this is
    checked rather than added)

  The capability description gains a paragraph explaining why, in the style of the one already
  there. A side effect: `QuickSetupHost`'s existing `data-tauri-drag-region` starts working. Today it
  is inert, because `core:default` grants no dragging.

### 2.2 Page side

`src/platform/windowChrome.ts` is the only module that knows about §2.1:

- It resolves `window_chrome` at startup and subscribes to `window-chrome-changed`. Outside Tauri it
  resolves to `{ left: [], right: [], native: false, doubleClick: "none", active: false }`, and
  nothing in §3–§4 renders.
- It exposes `useWindowChrome()` → `{ active, left, right, native, doubleClick, maximized,
  fullscreen }`.
  - `maximized` and `fullscreen` are refreshed on `onResized`.
  - Each refresh carries a sequence number, and a response older than the newest one already applied
    is dropped, so rapid maximize/restore cannot leave a stale icon.
- It has a test seam, `__setWindowChromeForTest(value)`, which the e2e scenarios use (§8). The seam
  feeds the same store that real values arrive in, so everything downstream of resolution is
  exercised.
- `AppShell` stamps `data-window-controls-left` and `data-window-controls-right` (button counts) on
  its root, and CSS reserves space from those alone.
- `<WindowControls side="left|right" />` renders the drawn buttons. It renders nothing when `native`
  is set, or when that side's list is empty. Each button has a `Tooltip`: Minimize, Maximize,
  Restore, or Close.

The overlay style changes the height of the titlebar area that `godot_play/native.m` converts
through on macOS. Re-checking the Godot preview's placement is a plan step.

## 3. Drag areas

### 3.1 What drags

**Only nodes this change creates drag the window.** These are `<DragSpacer>` elements, and they
render only when `active` is true. Every drag starts on a `DragSpacer` itself, never on an arbitrary
element inside a VS Code strip, so no exclusion list of interactive elements is needed. Buttons,
tabs, inputs and scrollbars are simply not spacers.

| Spacer | Where |
|---|---|
| Sidebar head | the rest of the sidebar's first row, after the left controls (§4) |
| Strip spacer | inserted into every editor group's `.tabs-and-actions-container`, between the tabs and `.editor-actions`, in the same way `panes.tsx` already inserts the buddy header (`titleBarSlot`) |
| Header spacer | in buddy mode, between the session title and CHAT / Done / actions (§5) |

The outer 6px gutter between panels is **not** a drag area. It belongs to the window's resize
border and the rail's hot zone (§6).

### 3.2 Event handling

The handler is on `mousedown` and acts only when **all** of these hold:

- the primary button is pressed;
- no modifier key is held;
- `event.target === spacer`.

Then:

- `event.detail === 2` → run `doubleClick`:
  - `maximize` → `toggleMaximize()`
  - `minimize` → `minimize()`
  - `none` → do nothing
- otherwise → `startDragging()`.

Tauri's own drag-region script uses the same pattern. It works because the second press of a
double-click arrives as its own `mousedown` with `detail === 2`; the page never has to wait for
`dblclick`, which the OS drag loop started on the first press would swallow. Strip spacers also
`stopPropagation` the double-click, so VS Code does not open an untitled editor on the empty strip.

### 3.3 There is always a drag area

Every strip that holds a spacer is laid out with flex rules alone. There is no `calc` that has to
know other widths:

- tabs container, or session title: `flex: 0 1 auto; min-width: 0` (tabs scroll, titles truncate);
- spacer: `flex: 1 0 56px`;
- `.editor-actions`, CHAT, Done, and the window controls: `flex: none`.

So in any strip the content gives way first, and the spacer never drops below 56px. The one thing
that can still squeeze it is a strip narrower than its fixed parts:

| Fixed part | Width |
|---|---|
| actions | about 60px |
| window controls | up to 138px |
| spacer | 56px |
| **total** | about 254px |

To rule that out, the editor group that hosts the right-hand controls gets a minimum width of
**270px**:

- `EditorGroupView.minimumWidth` returns its active pane's `minimumWidth`, so CADRE's panes report
  270 while their group is the host.
- VS Code's default is `DEFAULT_EDITOR_MIN_DIMENSIONS` = 220×70 in
  `@codingame/monaco-vscode-api` 36. That is already more than the 116px a non-host strip needs
  (actions plus spacer), so non-host groups keep it.

The plan has to confirm that the grid re-reads the constraint when the host changes, which means
firing the group's constraint-change event. If it does not, the fallback is to raise the window's
`minWidth` instead, and this spec is updated.

## 4. Where the controls go

Recomputed on every workbench layout pass, so it follows splits, closes, mode changes and the rail
and chat-list toggles.

**Right list.** The drawn controls go at the right end of the top strip of the **top-right-most**
pane: largest `right`, then smallest `top`. They sit after that strip's actions, at the full strip
height (40px), and each button is 46px wide. In practice:

- Workbench mode: the top-right editor group's tab strip.
- Buddy mode with the preview open: the preview group's tab strip.
- Buddy mode with only the chat: the chat's hoisted header row.

Exactly one host exists at a time, and the e2e suite asserts it.

**Left list.** The controls go at the start of the top row of the **leftmost pane at least 200px
wide**. The rail, at 60px, is never that pane. The sidebar always is when shown, because its minimum
width is 240px (`SESSION_SIDEBAR_MIN_WIDTH`). Otherwise it is the leftmost editor group. That gives:

| Rail | Chat list | Host |
|---|---|---|
| pinned | shown | sidebar head; the rail stays to its left |
| auto-hidden | shown | sidebar head, which is now the window's top-left corner |
| pinned | hidden | start of the leftmost editor group's tab strip |
| auto-hidden | hidden | start of the leftmost editor group's tab strip |

The host reserves a leading inset: 78px on macOS, the drawn buttons' width on Linux, and 0 in macOS
fullscreen. On macOS the page sends `set_traffic_light_inset` after any layout pass that moved the
host row. On every other combination the sidebar has no head row, and it starts with the machine
switcher as it does today.

## 5. Session title sizing

`SessionHeader`'s rename `<input>` stops being `flex-1`:

- It is sized to its content, with `flex: 0 1 auto` and `min-width: 0`.
- When not focused, a long title is cut off with an ellipsis.
- Sizing uses `field-sizing: content` when `CSS.supports("field-sizing", "content")` says it is
  available. Otherwise a hidden mirror `<span>` measures the text, with no engine-specific branches.
  The detection runs on every engine, because support depends on the installed WebView2, macOS
  WebKit or WebKitGTK version.
- While editing, the field grows with what is typed, still under the §3.3 flex rules.

In buddy mode a header spacer (§3.1) follows the field, and CHAT, Done and the actions are
`flex: none`. Outside buddy mode, and in the browser, the same sizing applies with a plain
non-dragging spacer in its place.

## 6. Auto-hide workspace rail

A new persisted store field, `workspaceRailAutoHide: boolean`, defaults to `false`. It is loaded with
the same strictness as `sessionSidebarHidden` (`=== true`) and works on every platform and in the
browser.

- **Pinned** (the default): today's layout.
- **Auto-hidden**: the rail takes no layout width. A **hot zone** runs down the window's left edge.
  - It covers x = 0 to 6px, and on Linux it starts after tao's inner resize border, so resizing
    keeps priority.
  - Vertically it runs from the bottom of the left controls' host row to the window's bottom edge.
  - Entering it reveals the rail as an overlay.
- **The overlay:**
  - It is absolutely positioned with the rail's own width and padding.
  - Its top is the bottom of the left host row, so it **never covers the traffic lights or the drawn
    left controls**.
  - It is `bg-card` at exactly 0.72 opacity, with `backdrop-filter: blur(8px)` and a right-side
    shadow.
  - It slides in from `translateX(-100%)` over 150ms, ease-out. With `prefers-reduced-motion` it
    appears instantly.
  - It overlaps the hot zone, so moving the pointer from the zone into the rail is continuous.
  - Nothing reflows.
- **Hiding.** The overlay hides 300ms after the pointer leaves it, unless one of these is true:
  - a popup whose trigger is inside the rail is open (ServerMenu or the WorkspaceDialog), tracked
    by a hold count that those components increment and decrement;
  - focus is inside the rail.

  It hides immediately on Escape while focus is in it, and when the window loses focus while no hold
  is active.
- **Keyboard.** While hidden, the rail is `inert`, so Tab never lands on an invisible control.
  Keyboard users reach it through the `toggleRailAutoHide` chord, which pins it. Hiding moves focus
  out first (§6.1).

### 6.1 The two toggles

**Rail foot**, in this order: **auto-hide pin, Settings**. The chat-list toggle leaves the rail.

**Chat-list toggle.** There is exactly one, and where it sits depends on whether the chat list is
showing:

- **Chat list shown:** the toggle is at the start of the machine-selector row, left of the
  selector. On macOS the traffic lights keep their own head row above it (§4).
- **Chat list hidden:** the toggle is at the start of the top strip of the **leftmost** editor
  group.
  - In buddy mode it goes left of the hoisted session title.
  - In workbench mode it goes left of the first tab.
  - When the left controls are hosted in the same strip (§4), the order is: left controls, then the
    toggle, then the title or tabs.
  - When panes are split, only the leftmost group carries it. It is inserted into the strip the
    same way as the strip spacer (§3.1), and host selection uses the same layout pass as §4.

| Button | State | Icon (lucide) | Tooltip |
|---|---|---|---|
| Rail pin | pinned | `PinOff` | Auto-hide workspace rail (`<chord>`) |
| Rail pin | auto-hidden, seen on the overlay | `Pin` | Keep workspace rail open (`<chord>`) |
| Chat list | shown (beside the machine selector) | `PanelLeftClose` | Hide chat list (`<chord>`) |
| Chat list | hidden (left of the title or tabs) | `PanelLeftOpen` | Show chat list (`<chord>`) |

These labels, the `toggleSidebar` keybinding's description, and their `zh-CN` versions now say
**"chat list"** instead of "sidebar". With two columns that can collapse, "sidebar" no longer says
which one.

A new keybinding, `toggleRailAutoHide`, joins `KeyBindings` with a default of `Mod+Alt+B`, and it
can be changed in Keybindings settings. Tooltips read their chords from the live bindings.

**Focus.** `sessionSidebarToggle.ts` currently moves focus to the rail's toggle before the column
hides, because that toggle stays put. The toggle now moves with the state, so:

- hiding the chat list with focus inside it moves focus to the strip toggle once it has rendered,
  and falls back to the composer;
- showing the chat list from the strip toggle moves focus to the sidebar toggle;
- hiding the rail with focus inside it moves focus to the composer.

The `data-session-sidebar-toggle` marker moves to both toggle locations, with a state suffix.

With both columns collapsed nothing is lost:

- the rail is reachable through the hot zone and its chord;
- the chat list through the strip toggle and its chord.

## 7. Tooltips on every icon-only button

`components/ui/tooltip.tsx` (portal plus Floating UI, #1079) is the repo's only tooltip. This change
adds two things to it:

- `data-tooltip-anchor` on the wrapping `<span>`, so tests have a stable marker;
- disabled-trigger support: hover is detected on the span, and a disabled child gets
  `pointer-events: none`, so the span still receives the pointer. Keyboard users cannot reach a
  disabled button, so its tooltip is pointer-only. That is acceptable, because its label is still
  its accessible name.

**The audit.** Every button in `packages/client/src` whose accessible name comes from `aria-label`
and that renders no visible text gets wrapped in `Tooltip`, using its existing label string. A
button with no label at all gets one, which also fixes accessibility. A `title=` attribute on a
wrapped button is removed, so two labels never show. Buttons with visible text are out of scope.

**The guard.** It is two tests:

1. A static test scans `packages/client/src/**/*.tsx`, excluding tests and `ui/`, for JSX `button`
   and `Button` elements that carry `aria-label`. It fails when a match is neither a descendant of
   `<Tooltip` in the same file nor on an allowlist, and every allowlist entry needs a reason. A
   label on a reusable icon button that forwards it to `Tooltip` is recognised by that component's
   name.
2. A DOM test renders every scenario in `scenarios/registry.tsx` and fails on any visible button
   that has no text content, has an accessible name, and has no `[data-tooltip-anchor]` ancestor.

The static test covers states the scenarios never render, and the DOM test covers buttons built
indirectly. Neither proves that every runtime state has been covered, and the spec does not claim
it.

## 8. Testing

Each test below states what it asserts. Per the repo's working rule, each one is also seen failing
against the broken behaviour before it is trusted.

- **Rust unit tests** for the `gtk-decoration-layout` parser:
  - `appmenu:close` → `[] / [close]`
  - `close,minimize,maximize:` → left list
  - `close:maximize` → both sides
  - `:minimize,maximize,close`
  - empty and garbage input → the default
  - `icon`, `spacer` and duplicate tokens are dropped

  Plus a macOS-gated unit test of the CSS-to-AppKit inset conversion, run on the macOS runner.
- **Vitest:**
  - `windowChrome`: inactive outside Tauri; mocked `invoke`/`listen` for left-only, right-only, both
    sides, native, and runtime change; a stale `isMaximized` response is dropped.
  - `<WindowControls>`: renders the given list in order; swaps restore and maximize; renders nothing
    for native.
  - `DragSpacer`: starts a drag only on primary button, no modifiers, and the target being the
    spacer; `detail === 2` runs each `doubleClick` value; renders nothing when inactive.
  - Rail auto-hide:
    - reveal on entering the hot zone;
    - hide 300ms after leaving;
    - stays open while held by an open popup and while focus is inside;
    - Escape hides it;
    - `inert` when hidden;
    - persistence strictness.
  - The labels, icons and chord text for the four toggle states.
  - The two §7 guard tests.
- **Playwright e2e:** new small spec files, using `describe.serial` where they touch persisted state.
  Scenarios set the chrome through `__setWindowChromeForTest`, so host selection runs as it does in
  production.
  - Exactly one right host exists, and it is the top-right group in workbench, buddy-with-preview
    and buddy-only layouts.
  - The left host follows the §4 table in all four rail × chat-list states.
  - Exactly one chat-list toggle exists:
    - beside the machine selector when the list is shown;
    - at the start of the leftmost group's strip when the list is hidden, in buddy and workbench
      modes and with a split.
  - With 40 open tabs, and with a 300-character buddy title, `document.elementFromPoint` at the
    centre of the spacer returns the spacer, and its box is at least 56px wide.
  - A short buddy title's input is narrower than 50% of its row.
  - The auto-hidden rail takes 0 layout width. Hovering the hot zone reveals it without moving the
    sidebar's box. It never intersects the left host row. It hides after the pointer leaves.
- **Screenshots** of both layouts in workbench and buddy mode, light and dark, plus the rail
  overlay. These are reviewed before claiming the work is done.
- **Manual checks on real windows:**
  - Windows (this machine): drag; double-click to maximize; resize edges; the shadow; the close-red;
    maximized edges.
  - macOS runner: traffic-light alignment in all four §4 states, through resize, display change and
    fullscreen; the double-click preference; Godot preview placement.
  - Linux: the GNOME default (close only), a left-handed layout, and a live change of the setting.

## 9. Out of scope

- The Windows 11 Snap Layouts flyout (a follow-up, §2).
- A user setting to override the detected button layout.
- Switching workspace from the chat list while the rail is hidden (the hot zone and chord cover it).

## 10. Review record

One pass by Codex (`gpt-5.6-sol`), spec pasted inline, 30 findings. Each was triaged against the code
and the Tauri/tao sources:

- **Accepted and folded in:**
  - 1: browser scope stated (§1)
  - 2, 3: `detail === 2` handling and the macOS double-click preference (§3.2, §2.1)
  - 4: the gutter is no longer a drag area (§3.1)
  - 5: the overlay starts below the left host row (§6)
  - 6: left and right lists (§2.1)
  - 7: Linux source documented as best-effort (§2)
  - 8, 9: main-thread read and live update (§2.1)
  - 12, 13: inset coordinate contract and re-apply triggers (§2.1)
  - 14, 15: flex rules plus a 270px host minimum (§3.3)
  - 17: drags start only on our own spacers, primary button, no modifiers (§3.1, §3.2)
  - 18: everything is gated on `active` (§2.2)
  - 19: runtime `field-sizing` detection (§5)
  - 20, 21: `inert`, hold count, Escape and blur (§6)
  - 22: exact values (§6)
  - 23: static plus DOM guards, with the coverage limit stated (§7)
  - 24, 25: anchor marker and disabled triggers (§7)
  - 26: e2e goes through the chrome store's test seam (§2.2, §8)
  - 27: `elementFromPoint` hit test (§8)
  - 28: sequence-numbered maximize state (§2.2)
  - 29: fullscreen (§2)
- **Rejected:**
  - 10: Tauri 2 sets `shadow: true` and tao `undecorated_resize` for undecorated windows on Windows;
    this design relies on the framework for them and checks them manually.
  - 11: the follow-up wording now claims only that *this* design adds no Windows-specific native
    code.
  - 16: the sidebar's minimum width is 240px, which always fits the 78px inset; the "wide enough"
    rule is now an explicit 200px threshold.
  - 30: "seen failing first" is the repo's process rule, kept as stated. Each test now also names
    its assertion.

## 11. As built

Where the implementation differs from the sections above, and why. This section takes precedence
over them.

- **§3.3 and the 270px host minimum.** No pane minimum is raised. CADRE's panes could report one,
  but VS Code's file editors cannot, and a split is usually a file. Instead, the host strip's
  `.editor-actions` may shrink and clip, after the tabs and before the spacer. The spacer (56px)
  plus the controls (at most 138px) is 194px, which fits inside VS Code's 220px group minimum, so
  the gap and the controls always survive. `e2e/window-chrome-drag.spec.ts` crowds a strip to
  prove it.
- **§4: where the controls are drawn.** The controls are not drawn inside VS Code's strips. They
  sit in two *layers* pinned to the editor column's top corners
  (`components/chrome/EditorChromeLayers.tsx`), because the column also holds things that cover the
  strips: workspace pages, the engine notices, and Settings opened as a page. Window controls that
  vanish under a page are not window controls. Each layer measures its own width into
  `--cadre-chrome-left` / `--cadre-chrome-right`, and two kinds of row make room by reading those
  widths:
  - the strips, through empty reserving boxes (`workbench/windowChromeSlots.ts`);
  - the workspace page header, through its padding.

  The column's corners are, by construction, the top-left and top-right groups' strip ends. The
  left layer holds the left controls and the chat-list toggle while the list is hidden, so there
  is exactly one toggle on screen.
- **§2.1: re-applying the macOS inset.** The inset is re-applied on Tauri's `Resized`,
  `ScaleFactorChanged` and `Focused` window events instead of on NSNotification observers. Leaving
  fullscreen and a display change both arrive as one of those. The page also re-sends the inset
  whenever the host row moves.
- **§5: title sizing.** An invisible copy of the name sets the width, and the input is laid over it
  absolutely, so the input contributes no width of its own. This replaces `field-sizing` with a
  fallback, and behaves the same in WebView2, WKWebView and WebKitGTK. The copy takes VS Code's
  `font-size: 100%` rule for inputs in a workbench part, because that rule beats `text-base` and
  the field is really 13px there. The hover box uses the medium radius and 6px of padding each side.
- **Buddy mode moves the chat's close into its menu** (owner, 2026-10-27). With only the chat open,
  the header's right end is beside the window's own close, and two `x` buttons one step apart read
  as the same control. **Close chat** is the last item of the header's **…** menu there, with its
  chord shown beside it. In workbench mode the header is inside a pane, and its `x` stays.
- **Maximized, close is the top-right pixel.** With drawn controls on the right, maximizing drops
  the shell's top and right gutters, so the buttons reach the screen's corner.
- **Drag spacers only drag at the window's top.** A spacer below the editor column's top edge, such
  as a chat header hoisted into the lower group of a stacked buddy layout, is a plain gap.
- **§7: disabled triggers.** No `pointer-events` rule was needed. Chromium and WebKit 27.2 both
  deliver pointer events to a disabled button, so the tooltip's anchor hears the pointer anyway.
  This was measured with the rule removed in both engines, and an e2e case pins it. The source guard
  also covers assistant-ui's composer primitives (`ComposerPrimitive.Send` and the like), which
  render a button of their own. The rendered guard caught those.
- **Tests.** The e2e scenarios set the chrome through the `?windowChrome=` query (§2.2), and the
  module honours it only outside Tauri.

### 11.1 Code review record

Codex (`gpt-5.6-sol`) reviewed the whole diff, with the spec, piped in.

**First pass: 9 findings.** Accepted:

- #1: re-apply the inset to the main window only;
- #3: a lower header no longer drags;
- #4: the maximized corner;
- #5: focus hand-off from the rail pin and on window blur;
- #6: the rail chord yields to an identical chat-list chord;
- #8: wire the window before drawing a control;
- #9: subscribe to layout changes before reading the snapshot.

Rejected:

- #2: the coordinate handling is tao's own `inset_traffic_lights`, which Tauri's
  `trafficLightPosition` runs. A conversion unit test was added, and the AppKit side is checked by
  hand on a Mac.
- #7: recorded as the guards' stated limit (§7).

**Second pass, over the fixes only: 4 findings.** Accepted:

- #1: a focus fallback when no chat is open;
- #4: one-letter titles, fixed by overlaying the input.

Rejected:

- #2: chords are recorded through `eventToCombo`, so their spelling is canonical;
- #3: the same point as the first pass's #2.
