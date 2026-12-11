# Kax — Native Shell (`nsh`) Client

Ground-up reconstruction of Kax on [Native Shell (`nsh.dev`)](https://nsh.dev/), dropping all legacy web/TS UI libraries (React, Monaco, `@vscode/diff`, `@xterm/xterm`, Zustand, `react-markdown`) in favor of `nsh/base` native primitives (`Editor`, `DiffView`, `TextView`, `Terminal`, `Command`, `Dialog`, `Switch`, `ResizablePanelGroup`, `Input`, `Button`) and Kax's existing Rust workspace (`crates/`).

## Unified Workspace Layout

Kax uses one default Session + Reference layout with no separate Workstation/Workbench mode:

- **I1 (Session Column):** Holds at most one active session (or inline New Chat draft) with a hoisted 40px title bar, live model & permission-mode selectors, presence viewer badges, and no session tab bar.
- **I2 (Reference Column):** Exists iff at least one non-session reference tab is open (`Editor` file with `:line` jump, `DiffView` local or remote git diff, `Terminal` live shell, `Subagent` transcript inspector, or transient preview placeholder).
- **I3 (Derived existence & full width):** With no reference tabs open, the Session Column takes 100% width; closing the last reference collapses back to full width.
- **I4 (Per-session memory, cap 12):** Switching sessions remembers outgoing non-placeholder tabs (capped at 12, oldest dropped with a notice) and restores the incoming session's tabs.
- **Responsive stacking (`< 1200px`):** Below 1200px workspace width, Reference stacks above Session; at `>= 1200px`, Session sits left and Reference sits right.

## Architecture

- **`ext/kax-native/`** — Rust `nshm` bridge crate linking `kax-protocol`, `kax-transport`, `kax-archive`, `kax-forwarder`, and `kaxd`:
  - `LocalDaemon` & `KaxClient`: loopback identity auth (`present_loopback_token`), live `DaemonEvent` streaming, `CDR1` binary file read/write, live PTY shell bridging, `machine.models.read`, `machine.plugins.read`, `vcs.status` / `vcs.diff`, and `session.setModel` / `session.setPermissionMode`.
  - `RelayAccounts` & `RelayFleetClient`: OS-vault-hydrated account discovery (`kaxd::paths::read_accounts`, private keys never leave Rust), Ed25519 challenge/verify auth (`RelayRest`), remote machine roster (`GET /machines`), E2E-encrypted multi-machine transport (`MultiMachineTransport` + `RelayTransportClient` + `FileMachineKeyPins`), remote `vcs.status` / `vcs.diff`, and remote `machine.plugins.read`.
  - `LocalGit`: `-z` porcelain git status & unified diffs (including untracked patch synthesis) for `nsh/base` `<DiffView>`.
  - `NativePlugins`: inspects local `~/.kax/plugins` daemon manifests and `.nshpkg` native UI extension bundles.
- **`src/` & `App.tsx`** — Zero-npm `nsh` TSX UI:
  - `src/workspace.ts`: pure Session + Reference layout & memory state machine (I1–I4).
  - `src/links.ts`: file URL / `:line` & tool-call file path parser.
  - `src/theme.ts`: All 4 built-in Kax palettes (`Alaya Lab` default, `Quiet Editorial`, `Technical Precision`, `Warm Refined`) mirrored 1:1 from `packages/client/src/theme/builtins/*.json` via `nsh.json` `"theme"` and `setTheme(...)`.
  - `src/settings.ts`: `Storage`-persisted preferences (theme palette & color scheme, editor font size & soft wrap, default diff layout, sidebar width, approval notification preferences).
  - `src/desktop.ts`: native application menu & shortcuts (`Menu.setApplicationMenu`), OS approval notifications + dock/taskbar badge (`Notifications`), click-to-focus session routing, and window bounds restoration (`restoreBounds`).
  - `src/components/WorkspaceRail.tsx`: 60px far-left rail matching Kax's Tauri `WorkspaceRail` (Local machine, online remote fleet machines, quick access to Palette / Plugins / Settings).
  - `src/components/Sidebar.tsx`: 4-tab sidebar (`Chats` with search filter | `Files` | `Git` | `Fleet`) + footer utility bar (`Palette (⌘K)`, `Plugins`, `Settings`).
  - `src/components/SessionColumn.tsx`: Session Column with centered `800px` (`50rem`) reading measure, docked composer card, `<TextView options={{ streaming: true }} />`, clickable file links, tool file quick-open, subagent chips, model & permission selectors, presence badges, and FIFO approvals.
  - `src/components/ReferenceColumn.tsx`: Reference Column hosting `nsh/base` `<Editor>`, `<DiffView>`, `<Terminal>`, and Subagent inspection tabs.
  - `src/components/CommandPalette.tsx`, `SettingsModal.tsx`, `PluginsModal.tsx`: native `<Dialog>` overlays for `Mod+K` command palette (`<Command>`), persisted settings + `nsh/updater`, and daemon + `.nshpkg` plugin inspection.

## Commands

```powershell
cd nsh-client

nsh check                  # Rust cargo check + TypeScript 7 typecheck
nsh test                   # Rust unit tests + workspace invariants, headless UI & live daemon/PTY tests
nsh build                  # QuickJS bytecode bundle (.nsh/out)
nsh run                    # Launch native Windows (Win32/Direct2D) desktop app with hot reload
nsh package --target windows  # Package standalone Windows executable & archive
```
