# Kax — Native Shell (`nsh`) Client

See the [Tauri → NSH feature inventory](PARITY.md) for component-level checks, test coverage and remaining migration gaps.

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
- **`src/` & `App.tsx`** — Native `nsh` TSX UI. The transcript converter, tool descriptions, command parsing and English tool labels are shared with `packages/client`; its Acorn dependency parses Codex wrapper scripts without executing them.
  - Script and agent sessions are hidden by default. Choose **Workspace settings → Show sessions started by scripts and agents** to include them. Sessions you take over in Kax stay visible.
  - Asset Library asks before every purchase and finite native build allowance. Check the account, environment, and coin amount in the dialog. Import is separate.
  - UI Studio, Sync and Asset Library receive the app language on open and when it changes, without reloading the panel. The pinned Files heading and folder chooser also follow the app language.
  - Quick Setup fills the window. Scroll the steps horizontally on narrow screens. Escape or the setup close button saves your place unless a change is in progress.
  - Hover or focus the machine switcher to check the workspace and machine before starting a chat.
  - Shared projects only offer online machines available to the workspace. If a draft’s machine moves elsewhere, the draft keeps its prompt and waits for the original machine.
  - Projects uses the app language for counts, settings, roles and folder moves. Shared project cards count locations and chats across machines; edit a project to inspect its folders by machine. Hover its name in the settings sidebar to see the root path or first shared checkout. A disconnected machine stays selected with its folders visible and edits disabled until you reconnect or switch machines.
  - In Add Folder, Browse lets you choose a directory outside the detected list. The dialog keeps your filter while you add several folders. Only the folder being added is disabled. Escape cancels a move prompt or returns from the picker to the path you typed in Settings. Press Escape again to return to the project list.
  - If you remove the active local chat’s folder while Projects is open, closing Projects returns to a remaining chat or a new draft. In a shared workspace, closing Projects returns to Home if the open chat is gone.
  - Shared project settings disable changes while the relay is offline and reload permissions on reconnect. Retry the connection or a failed permission check in the dialog. Pending deletion, transfer and move confirmations close when the connection drops.
  - Grouping by folder puts nested chats under the closest registered folder in their project. Linked worktrees use their checkout when the repository root or worktree list identifies it.
  - When the selected machine has archived chats, the count below the chat list opens them.
  - Double-click a session title to rename it. Click elsewhere in the row to open the chat.
  - Press Right Arrow on a session to focus its preview. With a project heading focused, press Right Arrow to reach Pin in its preview, or Tab to reach the project menu. Long folder paths in project previews and settings keep the folder name visible. Hover a path to read it in full. Hover a session for its provider, model, machine and folder. Remote previews show the machine ID until its name arrives. Move into the preview to read it, or away to dismiss it immediately. Pin and Archive appear in the time slot. Archived chats can be pinned or unpinned there or from the menu; they stay archived until restored or messaged. Hover a project for its folders, a round dot for the question and final answer, or a tool's file target for its full path.
  - Consecutive Markdown pictures and videos wrap side by side. Arrow keys in the viewer step through the pictures in order, including repeated files. Videos keep their own player and remote URLs stay links.
  - Right-click an image in the conversation or viewer to open a tab, copy, attach the displayed version to the unsent chat, or download it. Local files also offer Open in Explorer.
  - When commenting on a project image, review the selected image, dimensions, timestamp, revision, and SHA-256 before staging. Preparing the draft is a separate decision.
  - Image tabs with the same filename show their folders. Hover a tab to see its full path. In the reference pane, right-click the image to copy or download it.
  - The file toolbar reports whether copying the path succeeded, was requested without confirmation, or failed. Files on relay machines support copying paths while local app actions stay disabled.
  - Hover or focus an animated chat image for playback, seek, loop, and enlarge controls. Paused controls stay visible. In the full-window viewer, use Left/Right to move between pictures, click the image to toggle actual size, or press Escape to return to the chat.
  - Hide and restore the sidebar without resetting the open panes. Drag its edge, double-click to reset, or focus the edge and use Left/Right (Shift for larger steps), Home or End.
  - A red history dot means the turn failed. An error the agent recovered from stays on its own step. Reply headers use the provider, model and effort recorded for that turn. They show the reported duration when available and mark failed and canceled turns even when the work is folded.
  - In the chat header, **… → Close chat** returns to Home. The chat stays in the sidebar and a running agent keeps working. The menu shows your configured shortcut.
  - The Chat or Terminal badge opens a scrollable explanation of the session mode and any machine limitations. Press Escape to close the panel and return to the badge.
  - If a running step reaches the stall threshold in Notifications, choose Keep waiting to snooze for the same interval or Interrupt and continue to queue a follow-up. Terminal sessions offer Interrupt only.
  - When opening a conversation takes more than 1.5 seconds, choose Retry to request its history again.
  - Type @ and a unique full name, then press Space to select a recipient. Pasting a name leaves it as plain text.
  - In a chat or new draft, type / to browse commands grouped by source. Use the arrow keys to move and Tab to complete a command.
  - Drop local files onto the message box in a live chat. Remove files individually before Send, including files with the same name.
  - Paste a screenshot into a new or live chat to attach it. The image stays in the draft until Send; the clipboard’s alternate text is not inserted alongside it.
  - Attachment chips distinguish images from other files. Removal labels and video preview messages follow the app language.
  - Hover over the paperclip or focus it with Tab to find out why attachments are unavailable. If a folder cannot accept files, the draft keeps them until you choose another destination or remove them.
  - The New Chat prompt describes missing selections and recovery limits for screen readers. A hint below the composer explains when a message is still needed.
  - In New Chat, you can add a folder on a writable machine even if the saved provider is unavailable. If adding fails, the dialog identifies the path and keeps it editable. Choose a supported provider before sending.
  - Recent folders only offer registered folders on the draft machine. If the same path belongs to several projects, choosing it keeps the current project when possible.
  - In Changes, click a file heading to collapse or expand its diff. Opening a file from the chat scrolls to it without reordering the list. Choose Last turn to follow new edits, or use Turns for a particular turn or the whole session. The scope menu also shows uncommitted, staged and unstaged changes, commits, and Branch comparisons. Search either side of a comparison without switching branches.
  - The response header stays at the top of long answers. Click it to see the intermediate work directly below the header, even when you are far down an answer. While the agent is working, the latest answer or tool group stays visible. Parallel commands stay expanded as results arrive. The group switches from Running to Ran when the last command finishes and folds when the turn ends, unless you toggled it. Work you opened during the turn folds again when it ends. Hover or keyboard-focus a failed step to see its exit code or failure label. Click a tool group and then a step to inspect its input and output. Scroll wide diffs sideways within each file. Line numbers stay visible as the code moves. The changed-files card includes files across the repository when a chat starts in a subfolder. Files the checkout reports as ignored appear under Other files alongside scratch files. Hover the heading to see the checkout. With Git enabled, hover a linked branch to see its directory. The changed-files card, diff details and command preview follow your language setting. Command details and previews wrap long shell commands with syntax highlighting. Scroll command output inside its card. Hover or click a verified file path in output to inspect or open it on the session machine. For other long results, including output without a matching call, use Show full output and Show less.
  - `src/workspace.ts`: pure Session + Reference layout & memory state machine (I1–I4).
  - `src/links.ts`: file URL / `:line` & tool-call file path parser.
  - `src/ui/tokens.ts` & `src/ui/icons.tsx`: Semantic design-system tokens (`EYEBROW`, `SECTION_LABEL`, `PAGE_TITLE`, `COMPOSER_CARD`, `SETTINGS_DIALOG_SIZE`, zero raw Tailwind palette colors), vector `KaxLogo`, and tinted Lucide-equivalent SVG icons.
  - `src/theme.ts`: All 4 built-in Kax palettes (`Alaya Lab` default, `Quiet Editorial`, `Technical Precision`, `Warm Refined`) mirrored 1:1 from `packages/client/src/theme/builtins/*.json` via `nsh.json` `"theme"` and `setTheme(...)`.
  - `src/settings.ts`: `Storage`-persisted preferences (theme palette & color scheme, display/body/mono fonts, transcript detail, editor font size & soft wrap, default diff layout, sidebar width, notification mode and background tasks, auto-register folders, separate wide and narrow Summary preferences).
  - `src/desktop.ts` and `src/notifications.ts`: application menu and shortcuts, desktop notifications with the shared Tauri event rules, inbox badge, account- and machine-scoped click routing, and window bounds restoration.
  - `src/components/WorkspaceRail.tsx`: 60px far-left rail matching Kax's Tauri `WorkspaceRail` (Local machine, online remote fleet machines, pending approval badge, Palette / Plugins / Settings).
  - The machine switcher and Machines page follow language changes for permissions, sharing controls, status dots and cached timestamps.
  - `src/components/Sidebar.tsx` & `ChatList.tsx`: `40px` `SidebarHead` with collapse toggle & `KaxLogo`, `MachineSwitcher` + `Search` button, `WorkspaceNav` (`New chat`, `Home`, `Projects`, `Machine settings`, `Archived`, `Plugins`), project-grouped `ChatList` (`SessionRow`), plus `Files` | `Git` | `Fleet` views.
  - Home shows sign-in command copy results beside the command. If a machine check fails, use Check again to retry without losing the last findings or an available Undo.
  - Account settings follow the selected language. Enter submits the password in the account deletion form; a refusal clears it. Workspace blocks list the affected workspaces and reasons.
  - The relay-only switch reports whether the current connection actually hides your address. Enabling it on a live connection asks before reconnecting. Switching accounts dismisses the prompt. Disabling applies to your next connection.
  - Plugins groups unreadable entries and broken packages under Not loaded on the selected machine. Expand to see more broken packages. A machine owner can delete a broken directory after confirming its name and machine.
  - Home checks for Godot when an enabled plugin needs it. In Plugins, expand Settings on the selected machine to choose a detected executable or enter a path. A single detected path is suggested until you save. Leave a saved secret blank to keep it, or explicitly clear it. Remote changes require machine management access.
  - `src/components/pages/`: `WorkspacePageHost` overlay hosting `LocalHomePage`, `SearchPage` (quoted phrases, filters, recent searches and live coverage by machine; Stop keeps completed results), `ProjectsPage`, `ArchivedPage`, and `PluginStorePage`.
  - `src/components/SessionColumn.tsx`, `transcript/`, & `summary/`: `RoundNav` dot rail, centered `800px` (`50rem`) reading column, quiet collapsible `ToolCall`/`ToolRun` rows, inline `RunningPlan` + `ActivityLine`, responsive `288px` `SummaryCard` (`Goals`, `Subagents`, `Outputs`, `Git`), centered `DraftPanel` with Recent Folders, and unified `ComposerCard` with `/` slash commands & `@` file mentions.
  - Settings → Experiments → Let plugins act without asking skips the extra confirmation after you select a chat and press Send in UI Studio. It defaults to off. It does not approve purchases or grant spending allowances.
  - Review colors code by file type and keeps line numbers pinned as you scroll sideways. For large diffs, Show more loads the next 400 rows. In the Committed menu, hover over the subject or relative time to see the full message title or timestamp.
  - Home lists idle worktrees as information in the environment check. Review the selection and estimated space before confirming cleanup. Changing the display language keeps the selection.
  - In a new chat, clearing a project or folder returns keyboard focus to its picker. Press Enter to reopen it. When you reopen a picker with a selection, that row receives focus.
  - Summary starts pinned at a chat width of 1144px. Closing it leaves the conversation in place. From 1448px the conversation is centered independently of the card. In smaller chats, use the header toggle to open a popover; Escape or an outside click dismisses it. The two visibility choices are saved separately. A dot on the toggle indicates the chat is reading older rounds.
  - Summary and MCP controls follow live language changes, including loop timing, subagent status and output labels.
  - Summary lists enabled sections from the chat machine in installation order. Compact sections close their plugin frame when folded. A section can draw its own HTML or publish a native panel and receive row actions. Session and Git data reads require the corresponding plugin permission and respect the section’s machine, folder or chat scope.
  - Git Summary asks enabled review plugins on the chat machine for pull requests. Disabling a plugin removes its live results while keeping pull requests recorded in chat history. Older Git packages without a review extension point use the legacy reader.
  - Git Summary recognizes a successful `gh pr create` with a single unambiguous pull request URL in the recorded output. The native reader handles commands and results on separate history pages without running transcript commands.
  - The Git summary reads the selected chat’s branch, upstream, session commits and file counts from its daemon. Commit and remote file actions open the corresponding diff. The panel combines recorded pull requests with open branch requests and shows referenced issues.
  - `src/components/SettingsModal.tsx` & `MachineSettingsDialog.tsx`: dual-pane `820×560` dialogs matching Kax's `SETTINGS_DIALOG_SIZE` (6 App Settings sections + 5 Machine Settings sections).
  - `src/components/ReferenceColumn.tsx`: Reference Column hosting `nsh/base` `<Editor>`, `<DiffView>`, `<Terminal>`, and Subagent inspection tabs.
  - `src/components/CommandPalette.tsx`, `SettingsModal.tsx`, `PluginsModal.tsx`: native `<Dialog>` overlays for `Mod+K` command palette (`<Command>`), persisted settings + `nsh/updater`, and daemon + `.nshpkg` plugin inspection.

## Commands

```powershell
pnpm install --frozen-lockfile  # Install the workspace parser dependencies first
pnpm --filter @kax/protocol build  # Types used by the shared parser
cd nsh-client

nsh check                  # Rust cargo check + TypeScript 7 typecheck
nsh test                   # Rust unit tests + workspace invariants, headless UI & live daemon/PTY tests
nsh build                  # QuickJS bytecode bundle (.nsh/out)
Get-Content -Encoding UTF8 Evidence.windows.steps | nsh test Evidence.fixture.tsx --target windows  # Review, stage, and prepare an unsent draft
Get-Content Panel.windows.steps | nsh test Panel.fixture.tsx --target windows  # Native WebView lifetime and actions (PowerShell)
nsh run                    # Launch native Windows (Win32/Direct2D) desktop app with hot reload
nsh package --target windows  # Package standalone Windows executable & archive
```
