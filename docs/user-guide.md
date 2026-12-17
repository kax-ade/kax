# Using KAX

Previously opened desktop conversations reuse their saved round previews while history loads.
Opening a conversation shows available history as soon as its fonts, layout and scroll position
settle across two animation frames. There is no fixed minimum delay, including for saved previews.
For a visible pane, settling is capped at the next animation frame after 250 ms once history is
available so ongoing updates cannot keep it hidden. Background panes settle when shown.
If the round index takes longer than about 1.5 seconds, KAX shows any messages already received
while it keeps loading the index. If there is still nothing to show, the conversation offers
**Retry** without waiting for the background request to time out.
On first opening a Codex conversation, the desktop can show the latest available text from a
bounded preview while the full history index loads. Round details become available when the
index arrives.
The previews keep the same layout when current history arrives. After an upgrade, an older
transcript cache is refreshed on its next open.
The history-dot rail and scrollbar space stay reserved across sessions, keeping transcript and
composer widths consistent whether a conversation is empty, short, or scrollable.
History dots highlight every round currently visible in the chat viewport. A round stays highlighted
when its agent response is visible even if its user message has scrolled out of view. Scrolling and
resizing update the highlighted range together. In long chats the rail follows
the newest visible round. Using the mouse wheel over the dots scrolls the chat.
Long user messages initially show about 20 lines. Select **Show more** to read the full message
or **Show less** to fold it again. Attachments remain visible either way.

This guide assumes you have installed KAX and followed the quick start in the
[README](../README.md#quick-start-about-five-minutes). It covers what each part of the app does,
how to work with other people, and exactly what leaves your machine and what does not. Read that
last part before you use KAX for anything sensitive.

New to KAX? Start with [Connectivity](#1-connectivity) and [Sessions](#2-sessions). Sections 6
and 7 cover privacy and the limits of approval routing.

## 1. Connectivity

KAX works with or without a server, and the difference is worth understanding before anything
else.

**Local only.** The app talks to the engine on the same machine over a loopback socket. No
account, no server, no network. You can start chats, drive agents and watch transcripts. This is
what the quick start's first three steps give you. If you never sign in, KAX itself sends
nothing off the machine.

**Remote workspaces are an experiment in the desktop app, and off by default.** Until you switch
on **Settings > Experiments > Remote workspaces**, the workspace rail shows only this machine and
Settings: no server button, no **+**, and no relay accounts under **Settings > Account**. Switching
it on brings all of that back, and everything in [Working with other people](#3-working-with-other-people)
assumes it is on. Switching it off again takes the window back to this machine and hides your
servers; it does not sign you out or forget them. The browser build is a relay client and has no
such switch. In NSH, enable this setting even if you saved a server in an earlier build.
Turning it off disconnects the relay. To reconnect, turn it back on and choose your saved
account under **Settings > Account**.

If the relay says this device was revoked, sign in again to the named account.
If the account was suspended, ask the relay operator to restore it. NSH stops
retrying either refusal, including during automatic reconnects, and keeps the
saved keys for reading archives.

If the selected machine disconnects or its encryption key is still unavailable,
NSH keeps the draft open. Check the connection and send again once the machine is ready.

If a remote machine comes back online while NSH is open, choose **Connect** on
the workspace’s **Machines** page. NSH requests that machine’s registered folders,
sessions, models and plugins without disconnecting your other machines. While
the relay stays connected, NSH automatically retries failed connections to
machines listed as online. When a refresh shows a machine offline, its
previous error and retry delay clear. Its sessions and live folder registrations
leave the list until the machine returns. Shared workspace folders remain listed,
and unsent text stays with the original chat.

Set your local display name in **Settings > Account > Local workspace > Display name**.
Saving updates the name shown in local session presence immediately and keeps it for the next
launch. Relay accounts keep their own display names.

### Provider connections

Open **Machine settings > Providers** and choose a provider by its name and logo in the narrow
left column. Its configuration stays alongside it in the right column. Each base provider (Claude, Codex or Gemini) can have several
connections; adding one without a name assigns a default name. Quick setup creates one default
connection for each base provider without duplicating existing connections.

Choose **OAuth / setup token login** to use the vendor CLI's existing login, or **Base URL +
API key** to use credentials saved in KAX's configuration on that machine. Stored keys are
never sent back to clients. The connection settings also keep the endpoint's model list.

The Gemini provider runs through Antigravity CLI. Its saved base URL applies when Antigravity is
already using Gemini API-key authentication. KAX passes the saved URL and key to `agy acp`.
Antigravity keeps its selected authentication method, so a session using Google sign-in can still
contact Google's service.

In a chat, selecting another connection of the same base provider restarts the agent and resumes
the same conversation. Switching to a different base provider still opens a fork.

### On your phone

KAX ships the same phone chat layout in two ways: as a mobile browser PWA at `/mobile.html` on
the address your relay serves the client from, and as a Capacitor 8 iOS/Android app in the
repository (`packages/client/ios` and `packages/client/android`, built with
`pnpm --filter @kax/client cap:sync`). Both work like a chat app: the conversation fills the
screen, and the button at the top left opens a sidebar holding the **workspace** (tap its name to
switch, to sign in to another server, to approve a sign-in on another device, or to sign out of the
one it names), the **machine** whose chats are listed, a **New chat** row, a search box and the
chats on that machine. Choosing a chat closes the sidebar. The pen button at the top right starts a
new chat on the selected machine.

To put the browser layout on your home screen:

- **iPhone or iPad:** open the page in Safari (or, on iOS 16.4 and later, any browser), tap
  **Share**, then **Add to Home Screen**.
- **Android:** open the page in Chrome and tap **Install** on the bar at the bottom, or choose
  **Add to Home screen** from the browser menu.

Both targets reach machines only through the relay, so sign in to a server first. On the installed
Capacitor app, credentials are kept in the OS Keychain (iOS) or Keystore (Android) and never fall
back to `localStorage`; the browser PWA keeps credentials in browser storage. Both are
**foreground-only** in v1: they connect while open, send no push notifications, and reconnect and
catch each open chat up on what it missed when you return.

#### Approving a desktop sign-in from your phone

On step 1 of the desktop sign-in dialog, choose **Sign in with your phone** to show a QR code
together with a copyable verification link, an 8-character sign-in code, and a 6-digit device
verification code. On a phone (or another device) that is already signed in to the same relay:

1. Open the sidebar, tap the **workspace** header, and choose **Approve a sign-in** (on desktop,
   the same button lives under **Settings → Account**).
2. Scan the QR code (where supported) or enter/paste the code or link, then tap **Review request**.
3. Check the requesting device type, the 6-digit device verification code, and where the request
   came from, then tap **Approve sign-in** or **Deny**.

An expired or denied code stops polling and never restarts silently — choose **Get a new code** on
the requesting screen to try again. If your account already uses a recovery key, approve the new
device's encryption key afterwards (or enter your recovery code) so it can read encrypted history.

### Quick setups

Fresh desktop installations open a tutorial across the app with one task per page:
**Appearance > Daemon > Node runtime > Agents > Import sessions**. Choose language, mode and theme
first. The System language option shows the detected language name in parentheses, such as
**System (English)**. The interface supports English, Simplified Chinese and Japanese (日本語).
Choose one explicitly to keep it across restarts, or choose System to follow your device
language, including Japanese language tags such as `ja-JP`. The interface setting is separate
from **Agent reply language**. Set that preference separately to request Japanese replies;
**Same as the app** makes it follow the interface language. Plugin-provided content, agent replies and vendor/tool
messages keep their own language. Mode choices are ordered System, Light, Dark. Other appearance
preferences remain in Settings. It recognizes what is already
configured. Continue advances; Back lets you revisit a task. Closing or pressing Escape
keeps applied changes and defers the remaining setup.
The tutorial title and steps share one row across the top, with generous margins around the page.
Appearance, Daemon, Node runtime and Agents reuse the configuration panels from Settings,
with the same typography and controls; Appearance shows only the three setup preferences,
and the tutorial keeps its daemon address behind a
small connection settings button.
Import sessions opens with an **Auto register** switch, on for a new install. An install upgraded
from an earlier version starts with it off, so nothing you left unimported is added. Such an
install also goes on listing the folders it showed before the upgrade, without registering them,
until you turn Auto register off yourself: then only the projects you created or imported are listed. On, every folder your local
sessions ran in becomes a project when you finish or close setup, and so does any folder detected
later; the step lists them rather than asking you to pick. Off, nothing is registered on its own:
tick the folders to import, or import none and your local workspace stays empty. A folder auto
register has added once is not added again, so a project you remove stays removed. You can change
the switch later on this machine's page, under Projects.
Before listing the folders, KAX asks this machine about each one. Your home directory, a folder
above it, a drive root and a top-level system directory cannot be projects, so they are not offered:
they appear under **Not offered** with the reason. A folder that no longer exists, a temporary
folder, KAX's own install folder, a system folder such as `C:\Windows\System32`, and a folder an
agent app made for a chat with no project (Codex's `Documents/Codex/<date>/...`) are listed at the
bottom with a label saying which, and start unticked; Auto register skips them, and you can still
tick one by hand. Auto register also waits for that check, so a folder it cannot get an answer about
yet is not added until it can. In NSH, a folder the machine couldn't check stays unticked
with a warning. You can still select it manually. Every other folder starts ticked in the setup.
Daemon, Node runtime and Agents show their information first, followed by source choices and
other settings. Borderless Item rows keep the same height when selected, and the runtime details
reserve the same space for errors and download feedback; the bundled runtime's Download or Update
button sits on the right. Selected Path rows show **version · path** with a bordered editable path
and a hint beside the Path label;
press Enter to apply a typed path. These layouts are
shared with the original Settings sections.
The agent list shows installation status and version, with a tick only after an authentication test
passes. Installation and update links are in the selected agent's panel. KAX recommends Claude
Code **2.1.332+** (the CLI paired with Claude Agent SDK 0.3.332) and Codex **0.173.0+** (the recorded
app-server contract). Older known versions show an update recommendation and can still be configured.
For experimental Gemini sessions, install Antigravity CLI and sign in by running `agy`.

Use the setup button in **Machine settings → Daemon** to resume the full tutorial. App Settings
contains app-wide preferences; a machine's own settings (its name, Node.js, providers,
sandbox and permissions) are in the separate **Machine settings** dialog. Open it from the
sidebar's **Machine settings** row or the home page's link for the machine picked in the switcher.
General is the first and default tab. **Basics** contains General and Permissions; **Agents** contains
Providers, Prompt enhancement and Computer use; **System** contains Daemon, Node runtime and Sandbox
(the local process controls appear only for this machine). Permissions also appears in a local
workspace, with your local user as the sole owner with full access.

On a fresh NSH installation, Quick setup opens automatically on an idle local
workspace. To start it manually, choose **Set up this machine** on local Home
or under **Machine settings → Daemon**.
In **Appearance**, choose **System** to follow the computer’s preferred language,
or select English, 简体中文 or 日本語. This changes the appearance controls and
Quick setup navigation. Some embedded panels and other NSH screens still use English.

If NSH can’t open your saved settings at startup, it keeps changes in this window
and leaves the saved copy alone. If a save fails, choose **Retry** to save your
current settings. The warning clears after a successful save.

In **Settings → Appearance**, use **Agent reply language** to request a language
with every message, follow the app language, or choose **Not set**. The request
travels separately from the text you see in the chat.
The **Daemon URL** field is also available under **Connection settings** in Quick setup.
Edits apply on the next connection. Use the local daemon's `ws://127.0.0.1:<port>`
address or clear the field to discover its port automatically.
In **Agents**, select a provider to configure its executable, authentication
and models on the local machine. **Test** sends a real message and updates
the agent status. Switching agents discards unsaved connection details.
**Set up later** saves your step and agent choice. **Resume setup** checks the local machine
again before returning to that step. On Import sessions, use **Import selected folders**
to register the checked folders, or **Open workspace** to finish without importing them.

On Windows, check **Machine settings → System → Sandbox** or the **Daemon** step in
Quick setup. **Enable sandbox** opens Windows setup. If it fails, choose **Show detailed
logs** for diagnostics and **Check again** to refresh. Stop running agents before
uninstalling: the Windows sandbox account and network filters are shared with other apps.

In NSH, **Machine settings → Agents → Computer use** shows the selected machine's
driver and access status. The owner can download or update the driver and choose
whether new chats can use it. On macOS, use **Grant access** to open the driver's
permission flow, then **Check again** after changing System Settings.

The default machine name, Prompt enhancement, and Computer use controls unlock when their update
finishes, even if the app refreshes the machine's settings during the update.

Folders belong to projects and are managed from project controls, not machine settings. Chat-list
order and history range are under **Switch machine → Workspace settings → Chat list**.
Only one of the two settings dialogs is open at a time: opening one closes the other.
Select a task within the tutorial to revisit it. Import does not require agent sign-in. Setup sets
up the machine running the desktop app. From a shared workspace, setup temporarily shows
This machine and restores your workspace on exit; running sessions continue. A sent operation
finishes before the workspace is restored. Browser clients direct you to the desktop app.

Finishing the full tutorial records completion. Reopening rechecks the actual machine;
it does not reinstall resources or create duplicate projects. A configured agent whose test
fails keeps its warning, and remains unavailable for New chat until the test succeeds.

### Agent process sandbox

Desktop launches run agent-originated child processes inside KAX's OS process sandbox by default.
The sandbox gives the agent's working folder and a temporary directory write access, blocks common
credential locations such as `.ssh`, `.aws` and `.git-credentials`, and limits network access to
the provider and package hosts KAX needs. The restriction follows the whole child process tree,
so a shell command that starts another program keeps the same boundary.

On Windows, the first run needs one elevated setup step to provision the sandbox account and its
network filter. The **Enable sandbox** button on the Windows **Daemon** page of Quick Setup opens
the UAC prompt and checks the result when it completes. The button is shown again whenever setup
is missing. A failed or missing setup is reported instead of silently launching an unsandboxed
agent. `KAX_SANDBOX=off` is reserved for local diagnostics and test doubles.

Windows sandboxed agents use the SDK or ACP stdio adapters. PTY mode refuses to start because
the runtime does not preserve terminal handles. Configured environment settings are forwarded
without replacing the isolated account's profile or the sandbox's proxy settings. Provider API
keys use runtime credential sentinels scoped to their provider endpoint, including a configured
Anthropic or OpenAI base URL. Other configured keys/tokens require explicit destination hosts
in `KAX_SANDBOX_CREDENTIAL_HOSTS`, a JSON object such as
`{"CUSTOM_API_KEY":["provider.example.com"]}`. Those hosts must also be permitted by
`KAX_SANDBOX_ALLOWED_DOMAINS` (comma-separated). This does not copy a provider login profile.

To remove the Windows sandbox, use **Uninstall sandbox** on the same Quick Setup page or run
`kax sandbox uninstall`. Stop running agents first. Removal opens a UAC prompt and removes the
shared sandbox account, its profile, group, registry setup, and network filters. This also affects
Gear Zero and other apps using the same runtime. Runtime CA files in `%ProgramData%\sandbox-runtime`
and `%LOCALAPPDATA%\sandbox-runtime` remain. Kax keeps requiring the sandbox after removal;
use **Enable sandbox** before starting agents again. macOS and Linux have no provisioned sandbox
account to uninstall.

The process sandbox and KAX's `fs.*` authorization serve different callers. `fs.*` remains
enabled because the desktop webview, browser clients, relay peers and plugins access files through
the daemon, outside the agent child process. The daemon still checks every request against project
roots, roles and protected roots; the OS sandbox adds a boundary around the agent itself.

Daemon shows state, version, process and storage details; its small connection
settings button opens the WebSocket address. Node runtime shows status, version and executable.
In NSH, open **Machine settings → System → Node runtime** for the selected machine.
Choose **Auto-detect** to clear a saved path, or choose **Path**, browse or type the
executable on that machine, then select **Use this path**. **Download** or **Update**
installs a copy for KAX. Choose **Bundled** to prefer it over the system copy.
Agents selection and connection settings share
one page, with installed versions beside each agent. The final page lets you select local
session folders to import. Import is optional, and setup does not ask you to create a project.

Either way, **the agent is still the agent**. Claude Code and Codex send your prompts, and the
files they read, to Anthropic or OpenAI, exactly as they do when you run them in a terminal.
KAX's encryption protects what travels between KAX peers and through the relay. It does not
change what the agent shares with its vendor.

**Through a relay.** Signing in to a relay adds four things:

- your sessions are reachable from your other devices and from people you share with;
- machines appear in a list, with who is online and who is watching a session;
- two peers try to open a direct, end-to-end encrypted WebRTC channel;
- when that fails, the relay forwards the same encrypted frames instead.

A relay is either the official one or one somebody hosts themselves
([deploy/README.md](../deploy/README.md)). It is two small services: `kax-api` for accounts,
workspaces and the org model, and `kax-relay` for machine and session registration, presence,
and forwarding encrypted frames.

### The environment check

This machine's page (the home page KAX opens on) runs an **environment check** every time it
opens, so a setup problem shows up before a chat fails on it. It lists what it found, problems
first, each with the engine's or the agent's own words beneath it and at most one button. An agent
you simply have not installed is not reported while another one is installed.

In NSH, **This machine** shows setup until the local engine, Node.js, an agent
and a registered folder are ready. **Check again** refreshes diagnostics.
**Test again** sends a test message through the affected agent only. The
engine checks agent configuration, MCP servers, unreachable endpoints and
unavailable models. Review the file, setting
and proposed value before choosing **Change it**. Home then shows the backup
path and **Undo**. Hiding unavailable models affects only Kax's menus. The
Projects controls appear when the local engine is connected.

| What it finds | The button |
|---|---|
| No usable Node.js, or a Node.js path you chose that no longer runs | **Open Node.js settings** |
| A Claude/Codex/Gemini path you chose (or a `KAX_*_PATH` variable) that points at nothing, or a program that will not run | **Open Agents settings** |
| An agent that starts through npm's `.cmd` shim rather than a native executable (Windows) | **Open Agents settings** |
| A program whose name and `--version` do not look like the agent | **Open Agents settings** |
| An agent's own settings file (`~/.claude.json`, `~/.codex/config.toml`) that does not parse | **Open Agents settings** |
| An installed agent whose sign-in KAX cannot see (a note: an API key in your shell, or Codex on its default provider, is invisible to it) | **Copy** its sign-in command |
| A test message that failed, naming the endpoint when it came from a settings file (for example an `ANTHROPIC_BASE_URL` nothing answers on) | **Test again** |
| No agent installed at all | **Install instructions** for Claude Code and Codex |
| An agent older than the version KAX was tested with | **Open Agents settings** (a note, not a problem) |
| Idle worktrees on this machine, with their size once they have been measured (a note) | **Review idle worktrees…**, which opens the [cleanup](#cleaning-up-idle-worktrees) |
| A Godot plugin is on (UI Studio, Godot Play, Gear Zero), no Godot path is set, and no Godot was found — or several were found, naming the one in use (a note) | **Open the Plugin Store** |
| An MCP server in `~/.claude.json` (yours or a project's) or `~/.codex/config.toml` whose address nothing answers on, or whose command is not installed | **Disable this server…** |
| A key in `~/.codex/config.toml` that the installed Codex ignores (for example `features.rmcp_client`) | **Remove this setting…** |
| Codex's `notify` set to a program that is not on this machine | **Remove this setting…** |
| `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` (either case), `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` pointing at an address nothing answers on — in the engine's environment, which every chat inherits, or in `~/.claude/settings.json` | **Check again**, or **Open Agents settings** for the settings file |
| Models in Codex's own list that the endpoint it is set up with does not serve (its `/v1/models`) | **Hide in KAX** |

**Check again** reads the machine again. **Test again** sends that agent one real test message —
the same test as the Agents settings page, which costs a small turn and records its verdict in
KAX's own state folder. While the engine is still running an agent's `--version` the page says it
is checking, and reads again until it knows.

The engine checks an address with a short connection attempt (two seconds, nothing sent), before any
test message spends a request on it. A base URL that a proxy variable routes is not dialled directly;
the proxy is checked instead. Which Codex keys are unknown is the installed Codex's own answer
(`codex doctor`, or `codex features list` on a Codex without it), so it follows your Codex version.

**Changing an agent's own config file.** **Disable this server…** and **Remove this setting…** are
the only buttons that change a file that is not KAX's. Each opens a confirmation showing the file,
the setting, and its value now and after; nothing changes until you press **Change it**. Then the
engine:

- writes a copy of the file beside it first, named `<file>.kax-backup-<time>` (for example
  `config.toml.kax-backup-20261022T093000123Z`);
- changes only that setting — comments, blank lines and the order of everything else stay as they
  were — and refuses if the file has changed since the check so that the value is no longer the one
  you were shown;
- disables a Codex server with `enabled = false` in its `[mcp_servers.<name>]` table; a project's
  Claude server by adding it to that project's `disabledMcpServers` (what Claude's own
  `/mcp disable` does); and one of your own Claude servers, which Claude has no switch for, by
  removing its entry from `mcpServers`.

A server that answers again by the time you press **Change it** is left on. The backup is readable
only by you (on macOS and Linux it gets the file's own permissions, created private).

The panel then shows what changed and where the backup is, with **Undo**. Undo puts the backup back
whole when nothing has written the file since; when the agent has (Claude rewrites `~/.claude.json`
while it runs), it restores only that one setting and keeps the rest — unless that setting itself was
changed after KAX's change, in which case it is left alone and the panel names the backup. Undo
works once, only for a change this engine made and recorded, and is refused if the backup was edited
or the file is now a link to a different file. Backups are never deleted by KAX. Over a shared
machine, only the owner can run the check or make or undo a change.

KAX and the agent do not share a file lock, so an agent writing the same file in the instant
between KAX's last read and its write can lose that write; KAX re-reads the file just before
replacing it and starts again if it changed, which leaves only that instant.

**Hide in KAX** hides those models from KAX's model menus on this machine, the same as **Hide**
on Machine settings › Providers › Models, where **Hidden** lists them for restoring. It does not edit
Codex's files, so Codex itself is unchanged; **Undo** in the panel restores the hide list as it was.
Proxy and base-URL variables are only reported: change them where you set them.

### Finding Godot

Plugins that run Godot (UI Studio, Godot Play, Gear Zero's web export) find it on their own, so
their **Godot executable** setting can stay empty. The engine searches, in order: `GODOT_BIN`, then
`godot` / `godot4` on `PATH`, then

- **Windows**: WinGet (`%LOCALAPPDATA%\Microsoft\WinGet\Packages\GodotEngine.GodotEngine_…`, the
  machine-wide `Program Files\WinGet\Packages`, and WinGet's `Links`), Scoop
  (`~\scoop\apps\godot*\current`, and the global Scoop), Steam (under `Program Files`, or at
  `Steam` / `SteamLibrary` on drives C: to F:, plus every library its `libraryfolders.vdf` lists),
  Chocolatey, and `Program Files\Godot`;
- **macOS**: every `Godot*.app` in `/Applications` and `~/Applications`, Homebrew's `bin`,
  `~/.local/bin`, and Steam;
- **Linux**: `~/.local/bin`, `/usr/local/bin`, `/usr/bin`, Flatpak, Snap, and Steam.

In the Plugin Store, a plugin's Godot setting shows what was found: a single install is filled into
an empty box (press **Save settings** to keep it), and several are listed for you to pick one. A path
you typed is never replaced. Godot Play still needs the official Godot 4.7 editor, so if the first
one found is another version, choose or type one that is.

### Appearance

**Alaya Lab** is the default for new settings; existing saved theme and font choices are retained.
Choose it in **Settings > Appearance > Theme** for charcoal-teal surfaces and cyan
accents in dark mode, or white panels on a soft blue-gray window with bright cyan buttons in light
mode. The theme follows the Alaya Studio design system: hairline-outlined panels, light
Geologica text, 8px corners and comfortable controls.

In both desktop clients, **Settings > Appearance > Fonts** lets you choose **Display** for
headings, **Body** for everyday text and **Mono** for code independently. In Alaya Lab,
**Use theme fonts** applies its bundled Geologica heading and body fonts without changing your
monospace choice. Selecting a theme alone preserves your font preferences; all fonts work offline.

**Export theme** saves the active theme to `~/.kax/gui/themes/<id>.json`.
Exporting it again replaces that file. The exported theme keeps its own font recommendations.
To make a custom palette, give the JSON a new ID and filename and reopen the app.
Built-in IDs take precedence.

In NSH builds with the bundled **Gear Zero** plugin, **Apply** in the plugin store
selects both the palette and its fonts. Choosing the palette in Appearance keeps
your fonts. Disabling the app plugin hides its palette and falls back to Alaya Lab
until you enable it again. A theme exported to a local file remains available after
restart, even when the plugin is disabled. Disconnecting a machine doesn't change the palette.

### Installing an app update

In NSH builds configured with an update feed, the app checks at launch and
hourly. **Always install at launch** installs the offered version now and opts
you in for future launches. An hourly check can show an offer but won’t restart
the app. Change the preference or check manually in **Settings → About**.
**Download manually** opens the download address supplied by the NSH feed.

When a new version is out, a banner in the side column offers **Install and restart**. While the
installer downloads, the banner shows a progress bar, how much has arrived out of the total size,
the download speed and an estimate of the time left. The speed and time are averaged over the last
few seconds, so they change smoothly. If the server does not say how big the file is, the size and
the time left read **unknown**, and the bar shows activity without a percentage.

Press **Cancel** to stop the download. Nothing is installed and the banner offers the install
again. If the download fails, the banner shows the reason and a **Retry** button.

On a slow connection, **Download manually** opens that version's GitHub Releases page in your
browser. Download the installer for your platform there, with the browser or any download tool,
and run it. Your running sessions are not affected either way: the engine keeps running while the
app is replaced.

### What's new after an update

The first time the desktop app starts after an update, it shows **What's new**: the release notes
of every version since the one you last saw, so a skipped update is covered too. Close it and it
stays closed until the next update. A new install shows nothing. If Quick Setup is open, the notes
wait until it closes.

To read them again, open **Settings › About › What's new** for the full history of every release.
The same changelog is on the download page, under the download buttons and on its **Full
changelog** page. The notes are in English.

In the native NSH client, **What's new** and **Show third-party notices** both work offline.
Builds configured with an official relay also link to known issues, beta terms and the privacy
notice for that host. If the browser cannot open a link, About displays its URL.

### Resizing and hiding the session list

Drag the right edge of the session list to make it wider or narrower (240 to 560 pixels). In a
small window it stops short of that, so it always leaves room for the conversation.
Double-click the edge to put it back at its default width. Once you have clicked the edge, or
tabbed to it, the arrow keys move it, by a larger step with Shift held, and Home and End take it
to either limit.

To hide the sidebar, press **Cmd+B** on macOS / **Ctrl+B** elsewhere, or use the sidebar button.
On macOS it stays in the window bar beside the close, minimize and zoom buttons. On Windows and
Linux it is in the list's top row while the list is visible, and at the start of the editor's top
row while the list is hidden. Press it again to bring the sidebar back. The chord works while you are typing in the
composer. Inside a terminal it is left to the shell, since Ctrl+B is a common shell and tmux key
there. You can rebind it under **Settings › Keybindings**. The app remembers the width and whether
the list is hidden.

Hovering over a chat in the session list opens its details. Moving away closes the details
immediately; you can still move into the details to select text, or keep them open with keyboard focus.

Right-click text to **Copy** it or **Select All** within the text you clicked, such as one
message or code block. Text fields also offer **Paste** when editable. On an image, right-click to
open it in a Kax tab, copy the image itself, add it to the chat draft without sending, or
download it. **Open in Explorer** is available for images backed by a file on the local desktop.

### The top of the list

The list's first row holds the [split K and KAX lettering](./branding/kax-logo.md) and, on Windows and Linux, the button that hides the
sidebar. The machine selector is the second row, with a search button on its right that opens **Search all chats** (also
**Cmd+Shift+F** on macOS / **Ctrl+Shift+F** elsewhere).

Search, the **Plugin Store** and **Workspace settings** open as dialogs over whatever you were
looking at. **Archived** opens in the main panel, like **Projects**.
Press **Esc** or the **×** to close one, and you are back where you were.
For example, if you open Search while creating a project, closing Search keeps the name and
folders you have entered. Choosing a search result instead takes you to that chat.

In NSH, typing previews matches from the current chat list and loaded messages.
Press **Ctrl+Shift+F** (macOS: **Cmd+Shift+F**) again to select the current query and replace it.
Pick a filter and a suggested value, or use the arrow keys and **Enter**. Remove
an individual filter with its **×**. **Escape** dismisses suggestions, then clears
the query, then closes search. Press **Enter**
or **Search** to include history from registered chats you haven't opened. For example,
`"blue sky" from:me` finds that phrase in your own messages. The dialog reports machines
that were offline or could only search part of their history. **Stop** keeps results already received.
Use **Narrow by** to add a machine, conversation or sender filter. The counts reflect the
results shown, and choosing a conversation uses its ID even when two chats share a title.
Use the arrow keys to move between results and **Enter** to open the selected chat.
The ten most recent queries are saved in local settings. Select a query to run it again,
or choose **Clear** beside **Recent searches** to remove them. Results are not saved.

You can move the window by dragging the empty part of the list's top row (the logo included) or
any empty part of the workspace rail on the far left.

### Auto-hiding the workspace rail

The narrow rail on the far left (Local, your workspaces, Settings) can get out of the way. Press the
pin at its foot (**Auto-hide workspace rail**), or **Cmd+Alt+B** on macOS / **Ctrl+Alt+B** elsewhere.
The rail then takes no room. Move the pointer to the window's left edge and it slides in over the
chat list; move away and it slides out again. While a menu or dialog you opened from it is up, it
stays. Press the pin again (**Keep workspace rail open**) to put it back in its column. The chord can
be rebound under **Settings › Keybindings**, and the app remembers the choice.

### The window's top edge

On macOS, the title bar shows the current chat's title, with the native close, minimize and zoom
buttons and the sidebar toggle on the left. Drag the bar to move the window, or double-click it to perform the
action selected in **System Settings › Desktop & Dock › Double-click a window's title bar**. The
buttons stay at the window's edge whether the workspace rail and chat list are shown or hidden.

On Windows and Linux, the desktop app's own top rows serve as the title bar:

- **The window buttons** sit where your system puts them. On Windows they are at the top right,
  after the editor's own buttons. On Linux they follow your
  desktop's button layout (`gtk-decoration-layout`), on the left, the right or both, and only the
  buttons it asks for: GNOME's default is just Close.
- **To move the window**, drag the empty stretch of any top row: after the tabs, after the chat's
  title in buddy mode, or beside the window buttons. There is always at least a little of it, even
  with many tabs open or a very long title. Double-click it to maximize or restore the window.
  In NSH, chat, reference, project and engine recovery headers reserve at least 56 pixels for dragging.
  Hover over Minimize or Maximize to see its name; Maximize changes to Restore when maximized.
- The chat's title is only as wide as its name, so a short title leaves plenty to drag. A long one
  is cut off with an ellipsis while you are not editing it.

## 2. Sessions

A **session** is one agent conversation: a `claude` or `codex` process, in one folder, on one
machine, with a transcript everyone allowed to see it can read.

When you switch chats in NSH, Git changes and `@` file suggestions follow the
selected machine, even when another machine uses the same folder path.
With the Git plugin enabled on that machine, expand **Git** in the chat
summary to check for local changes. Use the
refresh button to read the checkout again, **Diff** to see the full diff,
or select a file to open its changes. The summary lists up to 256 files.

In NSH, if the target machine reports that it cannot run the chosen provider,
the draft shows the reason and disables Send. Pick another provider or machine
to continue. Older machines may report a missing CLI only after you send.

In the desktop app, opening a conversation you have opened before shows the copy this computer
kept of it last time straight away, then brings it up to date as the machine answers, usually
within a second. That copy is for reading only: permission prompts, questions from the agent, and
**Branch in new chat** wait for the machine's own answer. The app keeps copies of about the 50 most
recent conversations per connection, under `~/.kax/gui`.

Mirrored Codex sessions are titled from the user request or saved task objective. Internal
continuation instructions do not become the title; a name you choose yourself takes precedence.

Session activity, including session summaries and compaction notices, uses the same compact
rows as tool calls. Open a row to read its details. Warnings and errors keep visible severity
labels; **Settings > Appearance > Transcript detail** controls which activity levels are shown.
At **debug** or **trace**, expand **full input sent to the model** below a prompt to inspect
the extra instructions sent with it. This appears only when the session recorded the full input.
In NSH, screen readers receive the latest message after a short pause. When a reply
continues, only the new words are announced.

In NSH, choose **trace** to inspect raw transcript lines. Expand a line to
read the payload. It stays separate from the assistant's answer, including
in the preview you see when hovering over a history dot.

Codex calls containing several operations appear under a summary such as **Ran 3 commands**,
with independently expandable cards for each operation. An expanded command's header says
**Ran command in ...**. **Agent input** shows the syntax-highlighted command and its arguments;
**CLI output** scrolls within the card. The command's panel icon opens its input, full output, and
exit status in the right-hand **Changes** tab. Current Codex sessions use native execution items to keep each output,
exit code, and duration attached to its actual command, even when parallel commands finish out of
order or their wrapper does not print the results. When individual results
cannot be identified, the first operation retains the original batch input and clearly labelled
combined output. NSH folds a completed Codex helper into its command rows
when they account for every command and all its output, including helpers with
an `@exec` timing directive. Extra output and errors
keep the helper visible.
Polling and input sent to an already running command are folded into that command's single
activity and output card. Open the command row to inspect the accumulated output.

### Configuring Node.js

Open **Node runtime** in the machine's **Machine settings** dialog (this machine's or a remote one's),
to choose the runtime used by plugin services. Its **Executable / CLI** section follows the
provider settings format: choose **Auto-detect**, **Path**, or **Bundled**, then check the resolved
runtime above the choices. Auto-detect shows the discovered executable's path and version.
Selecting **Path** shows a bordered path field inside its option, prefilled from auto-detect when no custom path is
saved. Browse for a file or type a path, then apply it with Enter. The details
follow the draft path, showing **Not checked** until applied and **Unavailable** with the daemon's
reason if it cannot run. Node runtime appears before Agents in Settings. Provider executable choices
use the same layout, with the selected executable's path and version visible beside the choice.
**Bundled** offers a download or update when needed. Each source has a hint beside its label.
A rejected custom path shows its diagnosis without adding a separate fallback-runtime sentence.
The invalid path remains saved. In setup, a red **Node.js error** replaces Continue until the
selected runtime is valid, even if the daemon can run a fallback Node.js. Correct the path or
select another runtime to continue.
The runtime details show its status, version and executable. A warning appears when the
active Node.js version is below the machine's minimum.

In a narrow settings pane, choose a section from the menu at the top. Wider panes show the
navigation rail.

### Letting the agent use your screen

Agents you run on a machine can see that machine's screen and use its mouse and keyboard — take
screenshots, read windows, click, type and open apps — through
[cua-driver](https://github.com/trycua/cua), an open-source (MIT) driver. Claude, Codex and Gemini
all get the same tools. KAX does not ship the driver: open **Computer use** in the machine's
**Machine settings** dialog and click **Download cua-driver**. Nothing is downloaded until you
click. The download is checked against a checksum built into KAX before anything is installed.

- **macOS** installs `CuaDriver.app` into `/Applications`, which is where the driver needs to be.
  If you already installed it there yourself, KAX uses that copy. Then click **Grant access**:
  CuaDriver walks you through **Accessibility** and **Screen Recording** in System Settings.
  The permissions belong to CuaDriver, not to KAX, so they survive KAX updates. New chats get
  computer use only after you have clicked **Grant access** once, so starting a chat never opens a
  permission dialog by surprise.
- **Windows** installs the driver into KAX's own data folder. There is nothing to grant.

Computer use is **on by default** once the driver is installed. The **Give agents computer use**
switch turns it off for every chat started on that machine afterwards. Only the machine's owner can
change it, and only chats the owner starts on the machine itself get it — a collaborator's chat
over a relay does not.

What asks: looking at the screen — screenshots, window and app lists — never asks, unless the agent
wants a screenshot saved to a file or a permission dialog opened. Clicking, typing, pressing keys,
launching or closing apps and reading the clipboard ask for approval, unless the chat is in
no-approval mode. Allowing one of those **for the session** stops that tool asking again in
that chat. While the agent is using the screen, a **Using this machine's screen** line shows under
the chat, and the driver draws its own cursor on the screen it is driving. **Stop** ends the
agent's turn.

In Codex chats, KAX's computer use replaces Codex's own built-in computer use, so there is one set
of screen tools and one set of approval rules. A KAX-installed driver has its anonymous usage
telemetry turned off.

### File status from version control

An open file's tab carries a letter for its version-control state: **M** modified (yellow), **A**
added and **R** renamed (green), **D** deleted and **!** conflicted (red), **U** untracked (grey).
An ignored file's tab carries no letter: a checkout can ignore thousands of files, so the badges
leave them out. The colours are the theme's own. The state comes from the plugin for the
checkout's version control: **Git** for a git checkout, **Perforce** for a Perforce workspace —
Perforce counts files opened in any changelist, files changed on disk without `p4 edit`, and files
waiting on a resolve. With the plugin turned off, a git checkout falls back to KAX's built-in git
reader, and a Perforce workspace shows no file status.

### Letting the agent use your plugins

Plugins can give the agent in a chat tools of their own. For example, Claude or Codex can list your
Godot scenes, check the pull requests for the chat's branch, or generate a sprite with Asset Studio.
The agent finds these tools by itself once the plugin is turned on; in a chat they appear as tools
from a server called `kax`. A tool that only reads runs straight away. A tool that changes
something, such as generating an image with a paid provider, asks you first in the chat, like any
other approval; decline it and the agent is told you said no. Turning a plugin off takes its tools
away from the agent's next request. Tools are available only in chats you started on your own
machine, not in chats a collaborator started on it.

The plugins that come with KAX offer:

- **GitHub** and **GitLab**: the pull or merge requests for the chat's branch.
- **Godot Play**: whether Godot is installed, the Godot projects in the chat's folder, and their
  scenes. It also brings a skill, `kax:godot-play-gameplay-brief`, to chats started after you turn
  Godot Play on (it is off until you do): before the agent builds a new
  game, mechanic or other change to how a game plays, it shows you a short design brief -- the core
  loop, controls, how you win and lose, what the first build will include, and a sketch of the
  screen in text or a diagram, or a tiny playable prototype -- and waits for you to confirm or
  change it. Say "just build it" (or "直接做") to skip the brief; it is also skipped for bug fixes
  and changes that do not alter how the game plays.
- **2D Asset Studio**: its projects and their images, creating a project, and generating or editing
  an image (these ask first).
- **Perforce**: the chat's client workspace and stream, its pending changelists and shelves, and
  who holds a file open; and, asking first, creating a changelist, opening a file for edit into it,
  and reverting a file this chat opened. It never submits.
- **Unreal Project**: an Unreal Engine project's targets, modules and their dependencies (checked
  against the engine, so a missing or misspelt module is caught before a build), plugins and config.
  It also brings a skill, `kax:unreal-project-unreal-cpp`, with the rules Unreal C++ has to follow.
- **Unreal Build**: building, cooking and packaging with UnrealBuildTool and RunUAT. These start in
  the background and ask first; the agent then polls them and reads their errors as file, line and
  message rather than as the raw log.
- **Unreal Test**: running the project's automation tests in a headless editor and reading each
  test's result, with the failing file and line.
- **Unreal Crash Triage**: the project's crash reports, with the frames in the project's own code
  turned into function, file and line (when `llvm-symbolizer` is installed and the crashed build
  is still on disk), and crashes grouped by the bug they share. Nothing that identifies the machine
  or account is read from a report.
- **Unreal Content Audit**: oversized textures, meshes with too few LODs, long uncompressed sounds,
  leftover redirectors and unreferenced assets, found by a headless editor reading the project.
- **Unreal DataTable**: an editor tab for a DataTable's CSV or JSON source -- a grid typed by the C++
  row struct, which refuses a value the importer would reject -- and reimporting it into the asset.
- **Unreal Insights**: an Unreal Insights trace turned into frame times and hitches, the slowest
  functions, and what got slower between two traces; it can also capture a trace of a level.
- **Unreal Assets**: meshes, characters, animations, materials and levels exported to GLB or FBX by
  the editor, into the project's `Saved/KaxExports`, where the 3D previewer finds them.
- **Unreal Live**: an Unreal editor that is already running, driven while you watch -- placing and
  changing actors, screenshots of the viewport, playing the level and reading what it logged. It
  starts the editor for you, or uses one you started with *Enable Remote Execution* turned on.
- **Unreal Farm**: building, cooking and packaging on **another machine** of your account -- a build
  box -- from a chat on this one. Each tool names a machine from its own machine list, the work runs
  there under that machine's Unreal Build, and its status, errors and log come back here. The other
  machine needs Unreal Build installed and turned on. Only this machine's owner can use it, because
  the other machine acts on your account's behalf.

Each chat is **bound to its own changelist**, even when several chats work in the same Perforce
workspace. The Perforce section of a chat's Summary card shows that changelist and what is open in
it, and lists the workspace's other changelists; click one to bind the chat to it instead. The
plugin reads the server, user and client from a `.p4config` in the project or a folder above it, or
from the plugin's settings.

Plugins can also teach the agent how to use those tools well, with **skills**. A skill is a short
guide the agent reads when the task calls for it; you do not have to ask for it. Claude and Codex
list a plugin's skills as `kax:<plugin>-<name>` (2D Asset Studio's is `kax:asset-studio-game-art`).
A chat picks up the skills of the plugins that were on when it started, and, like tools, only in
chats you started on your own machine.

And plugins can add **prompts** to the `/` menu, grouped under the plugin's name: a ready-made
request you finish with your own words. Type `/asset-studio:sprite a knight with a blue cape` and
the agent is sent 2D Asset Studio's full instructions for making a sprite, with your words in them.
The chat shows the message as the agent received it. Prompts work with every agent.

Plugin authors: see [Plugin tools, skills and prompts for agents](./plugin-agent-tools.md).

### Game Library, starters and existing folders

Enable **Game Library** in the Plugin Store and open it on a machine you own. Choose a **Game title** and **Starter** (Godot 4 2D/3D or Web 2D/WebGL 3D), set a default games directory if wanted, and choose **Review new game**. Review the unique new-folder path and exact file list before explicitly trusting the project scope and choosing **Create game**. Starters are original, self-contained files; no dependency install, build or agent runs during creation.

To adopt an existing game, choose or enter its folder and select **Inspect folder**. The picker/inspection write nothing. Review the selected game/build root, actual registered repository root, recognized immediate-child candidates, nested repositories and project configuration paths. Choose a child candidate if that is the game you want. A bounded scan explicitly reports incomplete large/deep/unreadable trees. Trust applies to the entire named game/repository/parent configuration scope, including changes by its authors. Trusted settings and hooks may execute when you later start an agent.

**Add to library** exclusively creates an absent `.kax-game.json` and, if absent, `NOTES.md` inside the selected game folder. It preserves every existing file, Git/Perforce state and nested repository. Existing Game Ideas manifests retain identity and provenance. A changed preview requires a new review. Interrupted writes keep their partial folder and save its path for inspection; no automatic cleanup or repair occurs. Inspect and explicitly adopt/restore that folder before another creation/adoption writes to a different path, or choose **Dismiss notice and keep files** to forget only its notice. Copy the displayed path first if you want to inspect retained files later.

Search matches titles and paths. **Pin**, **Move earlier/later**, **Rename title** and covers organize cards. Move controls reorder matching visible games within their pin group. Rename creates a local display-name override. New cards follow the project manifest title; **Use game name** clears an override. Older library names remain overrides until reset. Project covers also appear here. A local cover wins until the project cover ID changes; **Reset cover** returns to the project cover. **Unlist game** hides its card while retaining files, metadata and chat history; **Show unlisted** restores it. Inspecting its same manifest-bearing folder also restores the retained entry. Duplicate copied IDs or a missing/changed manifest at a listed path are refused instead of silently assigning old history to new content. A developed game can replace its original starter files while retaining the same manifest identity.

**Open chat** requires another explicit folder trust review, then prepares a normal draft. Existing unsent chats are preserved; choose the provider/model and press **Send** when ready. Local organization, display overrides, uploaded local covers and the default directory are saved in this browser for the connection, machine and viewer, not synced to another device. Clearing browser data retains the actual game folders and manifests, which can be adopted again.

### Game Design in project files

Enable **Game Design** and open it from a project or chat's plugin picker. A game needs `.kax-game.json`; create or adopt it in Game Library first. If the registered repository contains the game, enter its relative **Game subfolder** and choose **Open folder**. Leave it blank when the workspace is the game.

**Notes** edits existing level-two chapters and offers suggested ones. **Save chapter** updates that chapter, retaining preamble, unknown chapters, Rules and unrelated newer edits. A changed or duplicate chapter refuses to save. Refresh keeps your draft and original baseline; compare the latest saved text, then discard or explicitly keep your draft against that baseline before saving again. Opening another folder asks before discarding drafts. Reopening reads the saved files.

**Name & direction** saves the game title, localized names (`en = Name`, one per line), genre, art direction and comma-separated target languages to the manifest. Leaderboard plans have localized names, unique IDs, score order, run/total aggregation and finite bounds. Languages describe targets; translations and live leaderboard services are separate. **Values** edits actual `data/values.json`, using quick controls for scalar values or full JSON. Saving an absent file creates it explicitly. Whether a running game uses the new values depends on its own code.

**Reference board** saves covers and visual references as real images under `references/kax-design/`, linked from the manifest. Choose an image, then **Save selected image**; cancellation writes nothing. Edit captions, reorder or remove references without deleting image files. Removed images and interrupted attachments appear under retained images for explicit reuse. New uploads accept static PNG/JPEG/WebP up to 512 KiB, 4096 pixels per side and 16 million pixels; the board holds 24 references. Library cards resolve the same project title and cover while retaining explicit local overrides.

The read-only `kax_game_design__read_design` agent tool reads the actual notes, values, design and image paths. Agents can also read them normally. Saving starts no inference and does not change project instructions, README, build/engine configuration or Git settings. Each source is read separately; the result is not a multi-file transaction. Values and metadata saves refuse stale fingerprints, duplicate JSON keys and unsafe integers instead of dropping or rounding unknown data.

### Game Assets: requirements and file evidence

Enable **Game Design** and open **Game Assets** from a project/chat's plugin picker, the Game
Design page, or either asset studio. Enter a relative **Game subfolder** when needed; leave it
empty for the workspace game. Links carry the selected game folder into the destination tool,
including a nested game; leave its subfolder empty there. The existing 2D/3D studios remain the editing tools.

**Requirements** groups supported `data/things.json` and `data/needs.json` rows. Fold groups,
search, filter kind/availability, add a stable ID, and explicitly save names, descriptions, make
preferences, references, file bindings and Final/Placeholder declarations. Missing means no regular
bound file; code looks and explicit markers are placeholders. Made means the file exists. **Final**
is a separate explicit declaration, including when the file is missing, and is excluded from make
requests. Unsupported adopted formats stay untouched with a warning. Source conflicts retain the
original draft and fingerprint through refresh: compare, explicitly rebase, or discard. Rebase
refuses a replacement game identity. A failed folder open keeps the current drafts.

**Files** shelves `assets/` and `public/assets/`, with separate thing/need bindings, descriptions,
mtime and literal code/data references, including relative paths and glTF resources. Used means
a supported source contains the literal path;
Unused means none was found in a complete scan; incomplete scans report Unknown. These labels,
a preview and a made file never prove runtime integration. Explicitly **Record current file
baseline** to persist SHA-256 fingerprints; only comparisons against that baseline produce New
or Changed. Initial files are Untracked. No chat authorship or completed build is inferred.

Select requirements, files or reference paths and choose **Add selection to chat** to review
copyable quoted context. **Prepare make request** accepts requirements and excludes Final. The
preview alone sends nothing. **Add draft to chat** revalidates the source and appends an unsent
draft to the writable chat that opened this tab; review it and press Send yourself. Project-only
instances offer copyable text. There is no provider, upload, generation, job or payment submission.

Choosing a computer file stays local until **Import selected file**. Imports copy up to 4 MiB
under a unique hash-prefixed `assets/imported/` name and refuse collisions; they do not bind a
requirement or integrate code. Only that import prefix can be moved to retained project trash,
after confirmation and fingerprint verification. Restore refuses occupied paths or changed payloads.
Existing code references and requirement bindings remain in project files and may need repair. Staged
imports and trash remain on disk; discard staged imports explicitly and inspect interrupted unknown
parts outside the editor. No project files are deleted automatically.

### Offline and imported model actions

Enable **Game Design** and **3D Asset Studio**, open the game root as the studio workspace,
and select a self-contained `.glb` in `assets/` or `public/assets/`. **Model actions** inspects
its skin joints and existing clips alongside the PBR and animation playback controls.

Expand **Offline action library · 252 free motions** and search the bundled Quaternius CC0
collection by English motion names or supported Chinese/Japanese search words. It works offline
without sign-in, provider keys or generation charges. Select up to 24 actions across result pages.
Cards show the library person's body at an expressive frame, rather than your model. **Preview
<action name>** plays that one action on the inspected model without changing your checkbox
selection or writing a file. Thumbnails need the updated Game Design and 3D Asset Studio packages;
older inventory replies remain usable as text.
Review the source/target joint list, suggested map and root motion scale before previewing.
Aliases support common humanoid names; ambiguous joints remain unmapped. Hips, head, both arms,
hands, legs and feet must be mapped. A hand with any missing finger mapping leaves all its fingers
unanimated. Existing clips stay in the model; adding an identically named clip is refused.

**Preview selected offline actions** renders a generated GLB in memory. Use the viewer's clip,
play/pause and speed controls to inspect it. Preview creates no project files or thing bindings.
Select the original model again or refresh to leave the preview. To keep the result, choose
**Keep as a separate asset** or an exact current non-Final game thing, then **Apply selected offline
actions** and accept host confirmation. This retains an immutable hash-named GLB in
`assets/imported/models/`. Only the chosen thing's file binding changes; code references need
separate integration. Reopen a retained model to add other actions deliberately.

For a local action GLB, enter its path and choose **Inspect action file**. Compare both rigs under
**Inspect bones and clips**, choose clips and review the explicit source-index to target-index map.
Choose **Exact matching rest transforms** or **World-rest pose retarget**. The latter samples
linear/step motion at 30 Hz, preserves target proportions, tolerates unmapped helper bones and
transfers only reviewed root displacement. Mapped ancestor order must agree and every animated
source joint needs a mapping. Uniform positive scale is required; changing bone lengths and animated
scale are refused. Preview and **Apply imported actions** use the same explicit retain/bind flow.

**Retained model versions** shows recent receipts. **Roll back game thing** restores an exact
binding and keeps both files. A separate asset has no binding to roll back. If binding restoration
succeeded but its receipt write failed, refresh the original and choose **Reconcile rollback receipt**.
Prepared receipts require manual inspection. After interruption, inspect
`.kax/model-action-versions.json` and the actual thing binding before retrying. Output, receipt
and catalogue writes are individually checked; they are not a multi-file transaction.

Models and preview outputs are limited to 4 MiB, with up to 24 selected actions, 64 resulting clips
and 64 retained receipts. Retargeting allows at most 120 seconds and 4,000 sampled frames per clip,
200,000 bone samples per request, and 4,096 accessors/views. Sparse accessors, required decoder
extensions, external resources, matrix nodes and nonfinite transforms are refused. Inspection replies
are limited to 48 KiB. Automatic rig creation and editable pose tuning are separate features. Playback is evidence of viewer animation;
verify the generated file in the game's engine before claiming runtime integration.

### Convert FBX for offline actions

Enable **Game Design 0.6.0** and **3D Asset Studio 0.4.0** with an updated client. Select a binary
FBX 7.4/7.5 in the game workspace's `assets/` or `public/assets/`, then choose **Convert and preview
FBX**. Selection opens the panel; the explicit action parses the file in a worker with a ten-second
deadline. The browser needs worker ImageBitmap, OffscreenCanvas and FileReader support. Conversion
runs locally without an account, native installation or network fallback.

Inspect the humanoid's skin, texture appearance and scale. **Import separate GLB** asks for host
confirmation and creates `assets/imported/models/<SHA-256>.glb`; it preserves the FBX and catalogue.
Then choose **Open imported GLB for offline actions**. Returning to the source offers verified
retained imports, including after restarting the app. Receipts in `.kax/fbx-imports/` record checked
source/output associations; browser-supplied output is independently validated, but this does not
prove that its contents were derived from that source. A receipt failure can leave a separate asset
for manual inspection. The service retains at most 128 receipt-directory entries and shows eight
matching imports; it refuses altered/missing receipt or output bytes.

This finite path supports ordinary triangle/quad skinned humanoids, embedded or exact sibling
PNG/JPEG textures, and supported transform clips. Source plus sibling files and output each fit
4 MiB; images fit 2048 × 2048, eight images and eight million aggregate pixels. Geometry is bounded
before loading: 100,000 input vertices/faces and 300,000 expanded vertices, with at most four skin
weights per vertex. Source animation has at most eight stacks/layers, 1,024 keys per curve and
16,384 total keys; Euler steps above 180° are refused. Constraints, blend shapes, layered textures,
unsupported maps/structures and general rig creation are refused. Phong/Lambert materials become
an approximate GLB PBR material; the preview is the appearance check. Unsupported/large FBX files
need preparation in another tool. Existing GLB/glTF viewing remains available.

### Fixed local Blender mesh tools

On a local Mac connection as the workspace owner, enable **3D Asset Studio** and **Game Design**,
open the game root, and select a self-contained static GLB in `assets/` or `public/assets/`.
Expand **Local Blender mesh tools**. Use Blender 4.2–5.x, installed from blender.org or through the private installer below; Kax
checks `/Applications/Blender.app/Contents/MacOS/Blender` by default. Enter another absolute
Blender executable path if needed. **Check Blender** asks for host confirmation before running
its version probe. The optional private installer is described below.

**Inspect model with Blender** asks for confirmation and returns bounded triangle, vertex and height
measurements without retaining an output or changing the game. Choose **Fewer triangles**, **Repair mesh**,
or **Height and facing** for a retained result. The triangle target is
12–50,000; height is 0.05–50 metres and facing turns in 90-degree steps. Only fields used by the
chosen operation affect its job. **Run fixed Blender tool** asks for confirmation, copies the
inspected source into private temporary storage and runs the fixed operation. A changed source
fingerprint refuses execution. Blender runs with your OS access; protected workspace isolation
is deferred. Factory startup and disabled auto-execution avoid loading project scripts and user
add-ons. These tools do not accept scripts or `.blend` files. They currently refuse animations,
skins, morph targets, extensions, external resources and models larger than 4 MiB.

Review the before/after triangle, vertex and height report. Simplification can change UV seams,
materials and topology; repair is heuristic. Fit checks height and puts the measured minimum on
the ground. **Cancel Blender job** requests direct-child termination. Jobs stop at 60 seconds and
64 KiB per output stream; there is no OS memory or network sandbox. Disable, disconnect or a
changed tab invalidates pending work. A failed job leaves the original model untouched.

A successful result is private until you choose **Import Blender result as new asset** and accept
the separate host confirmation. The host verifies its SHA-256, then uses Game Design's existing
checked import path. It creates a new hash-prefixed file under `assets/imported/` and opens it in
the existing PBR viewer. When the inspected model is worn by an editable non-Final thing, you can
instead choose an exact thing and **Import and bind Blender result**. Binding is a separate,
explicit action: Kax checks the inspected model, its version, the thing list version and the
imported asset version before replacing that thing. If any of those revisions changed, binding is
refused safely; a failed bind keeps the imported asset for inspection. Final things, animations,
skins, morph targets, arbitrary scripts and automatic code-reference changes remain unsupported.
This is separate from matching-rig action swaps and rollback.
The host records the checked imported path and digest, then releases the private copy. If the
acknowledgement is lost, the committed asset still remains on disk and the import returns its
receipt when available. **Discard private Blender result** removes only the private result.

**Refresh retained Blender history** reads local receipts after reconnecting, closing the panel,
disabling the plugin or restarting the daemon. Outputs are retained for seven days and receipts
for thirty days in private daemon storage. At most eight outputs (32 MiB total) and 64 receipts
are retained. Capacity refuses new work instead of evicting an unreviewed output. Explicitly
**Forget private Blender receipt and output** to free history capacity; sources and imported
assets are kept. **Review private Blender storage capacity** also lists minimal private custody IDs
from other workspaces, including deleted/replaced roots. Its separately confirmed **Forget
other-workspace private Blender custody** frees quota without reading their paths/reports,
restoring their results or deleting their source/imported assets.
Expired private outputs and receipts are cleaned on the next history or job
operation. Unknown storage refuses operations and reports the problem. Recognizable damaged UUID receipts
and orphan outputs have private-only cleanup in the capacity view; arbitrary unknown filenames
and an overfull custody directory require owner inspection.

History shows ready, interrupted, stale, missing, modified, expired and imported evidence.
**Restore retained Blender result for review** asks for fresh confirmation and verifies the
current workspace, game, unchanged source and actual result digest. It grants access only to the
current tab/connection/plugin generation, followed by a separate explicit import. History alone
cannot import or rerun anything. Previous running jobs become interrupted after restart and are
never replayed. A modified or missing imported asset is identified in its retained receipt.

An import attempt is recorded before Game Assets writes anything. A lost acknowledgement stays
**import-uncertain**, even across restart. Inspect existing assets first, then use **Reconcile
uncertain import and restore (may duplicate)** only if you intend to restore review access. This
requires a separate confirmation and can lead to another imported asset if the earlier commit
already succeeded. An in-progress import protects its evidence until the host settles; if its
host disappears before acknowledging completion, restart the daemon to mark the attempt
uncertain. Active evidence is not removed by expiry cleanup. No automatic replay or import retry
occurs.
### Retained editing in Blender

The always-present **Blender program** section can **Find installed Blender** without running candidates. It checks the remembered path plus the system and your user Applications folders; custom installs can be entered manually. On a local Mac desktop connection, **Choose Blender application** opens a native dialog for an app or its executable. Choosing only fills the displayed path; cancel keeps it. Browser/remote clients retain manual entry. **Use this Blender path** only fills the input. **Check and remember Blender** separately confirms the displayed executable, runs a bounded version check, and remembers it for this daemon across windows and restarts. Changed or missing programs are labeled; the version shown is the last observed check, and every job checks the exact requested program again. A failed/canceled check keeps the previous choice. **Forget remembered Blender** separately confirms forgetting only the path; apps, retained editors and game files stay. Another panel changing the choice requires Find and a fresh confirmation. This remains owner-local macOS.

On an Apple Silicon Mac with a local owner connection, **Install official Blender 5.2.1 privately** offers a separate confirmation for the fixed official download, SHA-256, size and daemon-private destination. Kax downloads exactly 346,264,899 bytes over HTTPS, verifies the pinned digest, mounts the image read-only, copies and checks the app, then detaches before publishing its private path. Reserve up to about 1.3 GiB for image and app, with a 2 GiB expanded-copy ceiling. Installation fills the input; **Check and remember Blender** remains a separate confirmation. It does not open the editor, write game files or change a previous remembered path.

**Cancel Blender installation** waits for owned-mount cleanup. Closing the originating tab, losing its local write scope, disconnecting or disabling the plugin revokes ongoing work. Native cancellation received after the private installation commits cannot undo it; refresh the information before retrying a lost reply. Every attempted install consumes its confirmation revision. Progress is scoped to the originating operation. An interrupted or uncertain mount retains private staging and blocks another install pending owner inspection; Kax does not replay it. At most two immutable private installations are retained, including orphan candidates; no automatic removal is provided. Other platforms and remote clients retain manual entry and **Official Blender downloads**. Update client, daemon and 3D Asset Studio together.

In **Local Blender mesh tools**, choose a non-Final **Game thing for Blender editing** and
**Open retained model in Blender**. Accept the host confirmation. Kax creates a private
uncompressed `.blend` once and reopens that same editing file thereafter, preserving your edits.
Keep **Compress** disabled when saving it; compressed saves remain on disk for direct recovery
but Kax cannot observe or export them until you save uncompressed again.
The Blender window runs with your OS access; its automatic Python execution and normal save backups are disabled for this window. Save
there, then review the saved card in 3D Asset Studio. The open panel checks for cards; **Refresh
Blender saved cards** refreshes explicitly. A changed-file digest must settle across two watcher
checks before a new revision appears. Observation resumes after daemon restart for editors
opened or observed saved within twelve hours. Reopening renews this period; refresh alone does
not. Disabling 3D Asset Studio pauses observation.

Saves also retain local evidence in the chat that originally opened the editor. Each card records
an immutable save ID, revision, digest and time. A newer save supersedes an older waiting card;
**Not now** dismisses only that observation. The cards reload after restart and never send a
message or automatically export, import or bind a model. Opening 3D Asset Studio from a chat
preserves that chat; reopening the same editor elsewhere does not retarget its evidence.
Project-only or older editors keep unbound evidence in the studio until you explicitly choose
**Bind save cards to this exact chat** from an authorized game chat. A project-only window cannot
choose a chat on your behalf.

In NSH, these cards appear below the transcript in a writable local chat with 3D Asset Studio
enabled. Use **Show 40 earlier saves** for older observations. Switching chats closes any
pending confirmation. Export and put-back also require Game Design on that machine.

In a chat, **Review current retained document** separately confirms an export. Check and remember
your Blender program in the studio first. The card distinguishes the observed save digest from
the current document and the digest captured for review. Each new card retains a private
`.blend` byte snapshot with its exact size and SHA-256, so review exports the selected save even
after the live document moves on. Cards written by older daemons may have no snapshot; they remain
readable and dismissible, while an older card without bytes is refused rather than exported under a
newer document's identity. Inspect the export/recovery report, then separately confirm **Put reviewed
edits back**. Recovered exports require **Restore reviewed export** first.
A newer save remains a separate waiting card. Interrupted or uncertain exports/imports require
inspection in retained Blender history; no recovery action repeats automatically. **Close
inspected review** releases that review slot and records its result state; it does not assert
that game binding succeeded.
Opening the export report only reviews the export. After importing or binding, inspect the
new outcome and explicitly check the receipt acknowledgement before closing. The card
records the matching retained Game Design history outcome (applied, prepared, rolled back
or uncertain), which does not prove the thing still uses that model now. A pending binding
acknowledgement keeps the review pinned; if the host was lost, restart the daemon and inspect
retained recovery before closing. Missing result receipts can be explicitly inspected and
closed; damaged metadata still requires owner recovery.

Kax retains up to 256 observations per editor and eight open reviews per editor, subject to
the existing shared result limits. It evicts superseded, dismissed or explicitly closed
observations first and displays how many older observations are no longer retained. Open export
and recovery correlations remain pinned. Watch expiration leaves documents and metadata in
place. **Forget private Blender editor** deletes its editing file and local save/chat cards;
export/import recovery receipts remain separately available.

Choose **Export saved Blender edits for review** and confirm. This exports a private snapshot
of that exact saved revision; a later save does not replace the reviewed result. The same
static-model limits apply to evaluated geometry, including saved mesh modifiers. Export uses
the active scene. Convert curves/text to meshes, apply geometry nodes, and make instances real
before saving. Pack external image resources in Blender and make linked objects local before
saving; export refuses unpacked resources. Inspect the report, then **Put saved Blender edits back into game**
and confirm the original thing/model/save/result and things-catalogue version. Kax imports an
immutable asset, then checks the exact non-Final thing and complete catalogue before binding.
Previous versions remain available through **Retained model versions** and checked rollback.
A catalogue conflict keeps the imported asset and reports that binding needs inspection. No
save automatically changes a game, and code references are kept.

Editor files live in the daemon's private state outside the game, so uploads, exports and game
checkpoints never include them. Sixteen editor slots are available, with a 64 MiB create/read limit per document. Larger saves remain on disk for direct owner recovery; Kax refuses to read them. Editors are not evicted automatically. Close Blender before **Forget private Blender editor**. **Review
retained editor storage** lists minimal custody IDs, including damaged/interrupted or old-workspace
editors; **Forget private stored editor** separately confirms deletion of only recognized private
files. Unexpected backup files require owner inspection. Source models and imported assets stay.

If an import or binding reply is lost, inspect retained Blender history's imported path, put-back
intent/report, and the game model's prepared/applied version history before retrying anything.
Binding may already have committed. Prepared receipts require inspection; reconciliation never
automatically repeats an import or binding. A changed original model/thing keeps the `.blend`
but refuses export/put-back until its game conflict is resolved. The sidebar’s **Retained Blender editors** > **Find retained Blender editors** discovers workspace-bound files even without a readable model. Confirm **Reopen retained Blender editor** to resume editing without changing game assets.

General Blender scripting, make-from-text, rigged processing and agent
Blender tools remain unavailable.

### Game Ideas before creating a project

Enable **Game Ideas** in the Plugin Store on an online machine you can write to, then open it at the machine level. **New idea** creates no game files. Chat about the design, choose **Godot 4** or **Web**, and fill the eight-field brief. **Save brief** stores edits; switching ideas saves them too. Ideas and original reference images are saved in this client, scoped to the connection, machine and viewer. They do not sync to another device. Delete a saved idea only after its inline confirmation; created game folders are kept. If another tab changed an idea, **Reload saved idea** loads its saved version and preserves this tab’s brief edits under **Restore my unsaved edits** for review before saving.

The assistant uses the machine's enabled Claude model under **Prompt enhancement**. It receives text and selected reference captions only, so it cannot see the images. Review a proposed brief and choose **Apply suggested brief** to adopt it. A changed design refuses old proposals. PNG, JPEG and WebP references can be marked in use or put aside; only those in use travel to the game.

Fill all brief fields and run **Check design** for seven design points and the top risk. The check shows its provider/model. Editing the engine, brief or selected references makes it stale. **Make it a game** requires a current check and asks you for a parent folder. It creates a fresh game folder containing a minimal starter, `NOTES.md`, `.kax-game.json`, a frozen conversation/check archive and the original selected images. Existing folders and unsent chats are kept. If writing fails, its partial folder is retained and the idea shows its path. If the creation reply is lost, the idea reports that the folder may exist; inspect that path before retrying.

Failed assistance keeps the sent question. **Retry idea reply** answers that question without adding it again, including the final conversation turn. Starting assistance reserves storage for the reply; another window cannot consume that space with brief edits while it runs. If there is insufficient room, assistance refuses before using provider credits. Retrying an interrupted handover preserves all earlier incomplete folder paths in the idea.

The action prepares a normal new-chat draft. Choose its provider/model and press **Send** to start implementation with the normal approvals. Opening an already prepared idea reopens that draft when no other unsent chat exists.

### Game Build flows, skills and recipes

Enable **Game Build** in the Plugin Store and open it on an online, writable machine. Create or
import Markdown flows, copy the starter flow, and edit their quick/build category and genre focuses.
Choose a project, flow, optional focus and work request, then **Freeze prepared snapshot**. Review
it under **Snapshots** and choose **Open unsent build chat**. The normal composer lets you choose a
provider and press **Send**. Preparing a snapshot starts no agent and does not replace an existing
unsent chat. Later library edits do not change a saved snapshot.

**Skills** separates user skills from packaged skills. Import a `SKILL.md` file or a folder of
Markdown references, read/edit its instructions and references, and enable the user skills you
want included in work prepared here. These are explicit prompt instructions for those runs, with
optional engine filters. Packaged skills are read from the machine; their individual switches need
an updated daemon and machine-owner permission, and affect the vendor's native skill loader in
future chats. Plugin enablement/dependencies apply to native loading; existing chats retain their
copies. You can inspect inert Markdown even when its owning plugin is disabled.

**Recipes** holds techniques for a failed check or concrete reported defect. Two original starter
techniques are included; add/import your own and use check ids or matching words to retrieve them.
Unrelated project recipes and retired recipes are excluded. Retrieval changes no lessons or outcome
statistics. **Lessons** preserves your explicitly authored/imported findings; automatic learning is
disabled. Importing a backup appends items and snapshots instead of replacing existing content.

The library is saved in this client's IndexedDB, separated by connection, machine and signed-in
viewer, with up to 100 authored items, 24 snapshots and 4 MiB of saved data. Save edits before
closing. **Export backup** downloads your library and frozen prompts; keep a backup before clearing
site data. On a revision conflict, **Reload library** shows the saved version and keeps this tab's
edits available under **Restore my unsaved edits for review**. Libraries do not sync across clients.

### Coordinated build execution

Enable **Game Build**, select a project and open **Run Game Build**. It requires the same local
machine owner on macOS/Linux, an updated daemon, Git and a clean named branch without nested
repositories. Choose a title/request, Claude or Codex and optional model, the original active-time
ceiling, a smaller wrap reserve, 1–8 parallel workers and goal/duration completion. Enter 1–8 check
programs with explicit argument arrays and timeouts. Select automatic landing only if you want the
daemon to fast-forward the exact checked integration onto the unchanged accepted branch. Accept
the frozen settings and confirm in Kax's interface. Accepted runs continue after the tab closes.
These are ordinary native sessions with your local account's process access and approvals.

A real lead plans in its own worktree and proposes required outcomes, work parts and disjoint
ASCII file/directory ownership. Review **Required outcomes and ownership**, then explicitly
approve. Workers cannot start before that decision. Every task has its own retained worktree,
immutable native session/input identity and durable receipt. The daemon observes managed native
shutdown before checkpoint or integration. Committed changed paths, including deleted and renamed
paths, must fit the approved ownership; dirty, nested or out-of-scope work remains retained.

**Stop and pause** prevents new admissions and waits for attributed writers/check processes to
settle. Only a clean pause offers **Resume with a fresh lead**; it preserves the original budget
and accepted plan without replaying any previous input. **Wrap checked work** stops further
workers and uses the remaining original ceiling to preserve/check committed integration. Resuming
a wrapped pause keeps that cutoff: a fresh lead can inspect retained work, but no new worker or
repair is admitted. A passing partial wrap remains incomplete. Goal mode finishes after every required part integrates,
a settled lead reviews the same revision, and every frozen command passes. Duration mode remains
available until wrap without generating artificial extra model turns. Parallel work counts once;
owner plan decisions, all-native approval waits and explicit repair waits do not spend active time.

The evidence view separates worker completion, integration, exact-revision command results and
actual landing. Every check uses a fresh worktree of the same committed candidate and records its
exit, output/command hashes, elapsed time and tracked-tree integrity. Commands need their own
installed programs/dependencies; one command's generated files are not copied into another check.
These command results do not measure gameplay or visual quality. First/latest passing
commits remain referenced even if a later candidate fails. Landing refuses an original branch or
revision that changed, uncommitted work and an incomplete/mismatched command bundle. Waiting for
manual landing retains a clean paused budget; after restart, reconcile that pause before a fresh
review or further landing decision.

A known merge conflict pauses after writers settle. Inspect its retained integration worktree,
resolve and commit that exact two-parent merge manually, then choose **Accept manually repaired
merge**. Acceptance verifies the retained source/destination parents and original ownership seam.
It never retries a merge, resets the project or edits a conflict automatically. Resume then asks a
fresh lead to review and runs checks for the new revision. Work outside ownership stays held.

After a daemon restart, active or uncertain execution requires manual process reconciliation.
Inspect every recorded native/check process and retained worktree before recording cleanup and
abandonment. Uncertain spending consumes at least the original ceiling and cannot be resumed.
A previously clean pause (including a known conflict pause) can be adopted after your explicit
cleanup assertion, preserving its known budget. This assertion cannot prove unknown descendants
stopped. Unknown provider errors remain held; reset times are not guessed from error prose. The
native run journal is private to the machine and remains separate from the client's build library.

### Builds board and external reports

After freezing prepared work, open **Builds**. Select an observed project chat to read its actual
child sessions and held live turns; **Versions** reads commits through the selected chat's repository
reader. Refresh explicitly. Bounded or unread history is labeled. A completed session or Git commit
does not establish a delivered game, current playable version, merge outcome or passing check.

For local-owner registered projects, explicitly select **Observed native run** to read the daemon's
native execution and custody journal. Runs are listed in UUID order; selecting one does not infer
an association with the prepared instructions. Workers and Steps preserve each native task's own
state and ownership paths. Versions keeps exact first/latest passing commits, the last recorded
integration checkpoint, frozen-command evidence and any matching guarded landing receipt. Later
failures do not replace retained passing references. A closed run does not imply a completed game.

**Morning** exports a text report of these observed facts, including accounting uncertainty,
remaining original spending sample, repair/wait state and omitted history. It infers no start date
and grants no execution or spending authority. Refresh explicitly; reconnecting, changing account,
project registration or plugin state invalidates pending reads. An unavailable/mismatched journal
is shown as unavailable instead of using a saved result.

On macOS, a selected native run also reads application-owned capture receipts. **Worker game
screens** appears only while the exact native task, session and capture are running; stale or
unavailable frames disappear. A receipt shows its captured source digest separately from observed
Git HEAD. Only a native build from a private checkout proves an exact Git revision. **Play this
exact captured build** opens its retained bytes in Game Preview after rechecking native custody
and integrity. This does not land code or modify the original project. The current-player label
requires an actually attached matching player; saved receipt metadata alone is insufficient.

In **Run Game Build**, select exact native target/build captures, enter an explicit Claude model
and judging instructions, and request a quote. Review the full frozen prompt, provider configuration
and image hashes, then accept the single appraisal. Kax's own confirmation shows both exact
images and the complete prompt before sending one paid tool-free Claude image turn. This
confirmation is required even when standing confirmations are disabled. Changing the provider,
images, quote or daemon invalidates acceptance. Codex image judging is unsupported. Cancel requests
native shutdown; an unconfirmed exit remains uncertain and keeps the isolated slot quarantined.
A daemon restart preserves interrupted judgments as uncertain and never replays them.

Each appraisal retains the requested model, provider-reported model when available, exact PNG and
source hashes, full prompt, raw reply and scoring uncertainty. The daemon sums the four bounded
criteria only when every score is known. These model opinions do not certify complete gameplay,
frame pacing or physical-phone performance. They are separate from command checks and landing.

External scores and media still require an explicit JSON import tied to the saved snapshot. Every
such report is labeled **origin unverified**; it cannot create a trusted native receipt, live worker
image, playable handoff or paid-turn authority.

Version-1 reports preserve exact full heads, reading revisions, round times and judge call ids,
requested/served provider and model, fallback/parse status and prompt/response hashes. The current
score requires the latest round to match the current reading, have a valid parse and explicitly say
its build loaded. Frame/action group averages have equal weight; every item must also meet the
reported bar minus two. Missing scores count zero within a group, while an invalid/stale round has
no current score. Play measurements stay separate and unmeasured checks remain labeled.

**Evidence** compares chosen embedded PNG/JPEG/WebP stills and WebM/MP4 clips. Imports check declared
SHA-256 bytes and media headers and never fetch a URL/path. Browser decoding may still fail; hashes
do not authenticate capture origin. Evidence references must match their round's exact head and
reading. Optimization details preserve units, environment and limitations; desktop measurements do
not certify phone performance. The plugin's report-format documentation describes the JSON contract.

**Open weakest-first follow-up draft** requires confirmation and opens an unsent chat anchored to
the exact report revision, head, reading and judge call. It sends nothing. Reports never authorize
execution, spending, merging or preview selection. Up to 16 reports fit within the existing 4 MiB
library limit; each import is at most 3 MiB. Backups include reports/media and remap snapshot ids
atomically on import. Deleting a snapshot deletes its report.

### Opening a plugin from the Plugin Store

In NSH, select the machine first. **Enable** and **Disable** change a machine
plugin only on that machine. **Uninstall** removes a non-bundled plugin from
this client's installed list across machines; it leaves the package on disk.
Choose **Install** to offer it again. App-only switches are saved in this client.

With **Desktop Pet** installed, NSH displays the companion when a connected
machine supplies its artwork. Drag it to move it, or hover and choose **Hide
the pet**. Use **Desktop Pet** in the chat’s **⋯** menu or the Plugin Store
to bring it back. Hiding it keeps the position and the installation.

NSH shows built-in provider logos and named plugin icons directly. For other
plugins it loads a PNG or simple SVG from the selected machine or the catalog.
If the image is unavailable or unsupported, the card shows the plugin type
or a puzzle piece.

**Remote File Manager** adds list and grid browsing to file and folder pickers, and a **Files**
button in the chat header opens a right-panel tab at that chat's working directory. Use the
Plugin Store to install the plugin and enable it on the machine you want to browse. Without
the plugin, desktop pickers for this machine use the operating system dialog; remote machines
and browser clients keep KAX's simpler directory tree.

In NSH’s remote picker, click a row to select it and the arrow beside a
folder to expand it. Double-click or press **Enter** to confirm. When picking
a file, Enter on a folder expands or collapses it instead.

The Store shows local and registry plugins in one list, with each plugin appearing once.
**Official** and **Installed** are tags and independent filters: combine either or both with one
contribution-type filter, such as **Editor** or **Agent**. With those filters off and **All**
selected, the list includes every plugin returned by your registry. A newer compatible registry
release offers **Update** on the existing row, including for bundled packages. Built-in providers
update with KAX; sideloaded packages stay under your control.

In NSH, choose a machine in **Plugins** to browse its packages alongside the registry.
Searching and switching machines reuse the current catalog. Choose **Refresh** to retry a
failed read. To change the source, edit **Registry URL** in the local machine’s **Daemon**
settings. Choose **Get** or **Update** to review a registry release, **Add from URL** for a
package link, or **Add from file** for an archive on this computer. Check the machine and
source before choosing **Add**. If an update changes permissions, the new version is already
installed but switched off. Choose **Turn it on** or **Leave it off** for that machine.

In NSH, **UI Studio** opens a read-only tab for a registered folder of the
current project. Choose the folder beside **Open** if the project has several.
Changing projects or disabling the plugin ends that tab's access. To send a
task to an agent, choose a writable chat in that folder, review the message
and destination, then select **Allow once**. The chat identifies UI Studio as
the sender. Saving files and runtime capture still require the Tauri client.

Bundled plugins offer **Disable** while enabled and **Enable** while disabled; they cannot be
uninstalled. Other installed plugins offer **Disable** and **Uninstall** separately. Disabling a
plugin keeps it installed so you can enable it again, including plugins that open an editor tab.
Its open frames and widgets stop, services revoke their live capabilities and stop their children,
and its tools, prompts, extensions and status contributions are withdrawn. New agent starts omit
its skills; an agent may retain instructions it already read, but cannot call the disabled tools.
Services blocked by a disabled dependency stop too. Disabling a theme restores an available theme; enabling it again
restores your saved choice.

**Open** on a plugin in the Plugin Store opens its tab for the **project** you have selected, not
for the chat in front of you. This is deliberate: the tab stays open when you switch between the
project's chats. If the project has several folders on the machine, KAX asks which one to use.
The Store has no "for this chat" option. A plugin opens for the current chat only when it cannot
open for a project, or when the selected project has no folder on this machine.
When a native plugin tab is reopened to show a different item, it displays the new selection.
The selection also carries over if a plugin update switches the open tab to a regular frame.

### Toolbox drafts and local result versions

Enable **Game Design**, then open **Toolbox** from its project/chat plugin picker or **Game Assets → Open Toolbox**. Select an adopted game subfolder and choose **Load game**. Actions use the displayed loaded game; loading a different game clears unsaved forms after confirmation.

**Available tools** reads the bound machine's live plugin roster. An available studio means its surface is installed and enabled; open that studio to check provider readiness, model, quote and spending consent. 3D Asset Studio provides model inspection. Toolbox reuses the installed Gear Zero account service for supported image, model, video, sound, music and voice operations; **Read Gear Zero operations and parameters** shows the current account’s advertised operations and options. OAuth registration and sign-in are handled separately.

Choose a request operation, write the request, and explicitly choose **Reference only** or an actual **Game thing**. Input media must be inspected before saving; changed inputs and thing declarations require refresh. Final things are excluded from generation drafts. **Save request draft** persists the request without starting work. **Retry as new draft** copies the full saved request and links the new draft to its predecessor; inspect input files again. **Review request in chat** revalidates sources and appends unsent text to the original writable chat. Review it and press Send yourself. Saving a draft still starts nothing. Choose **Execution provider**, then **Start saved request** on that draft. Native Codex uses ChatGPT included limits for static images with a mandatory usage confirmation and no API fallback. The configured image API uses its current model, estimate and mandatory host confirmation; action grids require a fingerprinted source image and use the existing animation service. Gear Zero operations use exact server coin prices and a finite allowance: enter a total from 0 to 200 coins and choose **Review finite Gear Zero allowance** for the original chat/account. A separate host review confirms each Toolbox dispatch. Read the advertised parameter descriptors before entering operation options as JSON. Model changes accept a retained source asset/job; image/audio input operations accept inspected local files or generated asset IDs. Multiview accepts two to four unique sides, including front, each with an asset ID or an inspected local path and SHA-256. Inputs and original game/thing declarations are revalidated before dispatch.

**Provider execution** retains actual provider request/job identities and polls their status; **Refresh provider jobs** reads them explicitly. Host dispatch intents are flushed to this app profile before effects, bounded to 64 executions per game/chat and 256 per profile; execution history displays four at a time. Reviewed native subscription metadata and Gear Zero account/environment are pinned at admission. A draft can be admitted once. Lost replies remain uncertain and never replay automatically; read the original provider history before saving a different request. Gear Zero’s daemon journal separately retains its native reservation, actual server job and confirmed refund. Native/API cancellation uses the provider’s existing cancellation contract; Gear Zero exposes no supported cancellation endpoint here. Cancellation never promises a refund. Physical-origin execution checks currently support macOS/Linux; the existing Gear Zero desktop account surface remains local macOS.

For saved Tripo drafts (`tripo.text`, local `tripo.image`, four-view local `tripo.multiview`, and retained-project `tripo.rig`, `tripo.animate`, `tripo.lowpoly`, and `tripo.texture`), **Automatic · ready Tripo first** (or **Tripo Studio · membership credits**) uses a ready local Tripo Membership account when the draft fits its direct operation inputs and options. The review shows the account, operation, prompt, source inputs/project, and output visibility. You can choose **Gear Zero** on an individual saved draft. When a ready Tripo account is available and you proceed with Gear Zero for a direct-Tripo-eligible draft (`tripo.text`, local `tripo.image`, or four-view local `tripo.multiview`), a second confirmation approves the exact coin-route exception. **Choose free provider first** probes host-verified ChatGPT/Codex, Blender, offline action-library, and Freesound availability before confirming any paid Gear Zero fallback.

After completion, **Copy verified result … to shelf** asks the host to download and verify exact bytes, copy them into `references/imported/`, and record an immutable Toolbox snapshot. The provider original stays intact. Copying never attaches a game thing or writes a shipping asset; **Import this version** remains a separate action. The destination is retained before writing. An interrupted copy may be incomplete; inspect its path before recording manually. If a late conflict prevents the snapshot, the destination remains visible for recovery. Results over 4 MiB and sidecar models remain in provider history for separate handling.

To keep a result, enter its workspace-relative media path, inspect the file, choose a result identity and optionally link a previous version or saved request. **Record immutable result snapshot** asks before copying exact bytes into the game's `.kax/toolbox/results/`; it preserves the source and records SHA-256. Reference snapshots stay outside shipping assets. Supported extensions are PNG/JPEG/WebP, self-contained GLB, MP4/WebM and MP3/WAV/OGG/M4A. GLTF/FBX and GLB external sidecars are refused; snapshots do not convert or prove media/runtime validity. Each snapshot is at most 4 MiB; a game holds at most 64 requests, 64 results and 64 MiB of snapshots. Saved entries display eight at a time; target labels shorten long names and retain exact IDs. Copy retained recovery paths shown after a late conflict before leaving the tab.

The shelf shows snapshot availability separately from original-source changes. **Import this version** confirms before creating a new unique `assets/imported/` file. Optionally choose a compatible thing; replacing a Final declaration requires acknowledgement and the whole things file must still match the loaded fingerprint. Old versions and originals remain intact. Import updates file declarations only: verify the engine actually consumes them. The agent's `read_toolbox` and `read_toolbox_request` tools read saved metadata/full drafts without executing work.

Choose **Browse results across games** to read saved result metadata from up to 200 listed games in your local Game Library. The default filter is the loaded game; choose all games, other games or one game, then search names or filter media kinds. Unavailable games remain visible as partial-search warnings. This browser does not check snapshot/source bytes. **Open original game Toolbox** opens that game’s existing project tab, where normal inspection and import confirmations apply. This requires the local owner, an online local machine, and an already registered game project (or a subfolder of one); it does not register folders. Changes to your library or connection invalidate the search; searches expire after five minutes. The loaded-game forms remain bound to the displayed game.

These local shelves and provider-backed execution are part of G23. Shared remote shelves remain separate work. Fake-provider validation establishes these contracts; production generation and vendor output quality require separate verification.

### Sprite actions in 2D Asset Studio

Open **2D Asset Studio → Sprite actions** to turn a local frame grid or a local action video into an animation. For a grid, choose its columns, rows and frame count. For a video, choose a start/end interval of up to ten seconds and 2–48 samples. Changes to source grid/count/interval clear the old output; extract again before export or import. Pixel cleanup runs locally in cancellable workers. Choose **Extract source frames**, then preview background colour removal, edge erosion, bottom-floor trimming and either a common crop that preserves motion or individual ground alignment. Set FPS and loop explicitly. **Drop final sampled frame** removes one endpoint; it does not synthesize a seamless loop.

To generate a grid, use **AI & versions → Generate animation**, review the existing model/cost confirmation, then choose **Prepare sprite action** on the candidate. Action-video generation is unavailable. Local extraction spends nothing and sends no source media to a provider.

**Open as new editable animation** creates a new Aseprite draft for the existing layer/frame editor. **Export sheet and descriptor** downloads the exact preview pixels and timing/layout metadata. To associate a sheet with a game, enter its subfolder (empty for the workspace root), choose **Load game things**, select an image thing and choose **Import new sheet and update thing declaration**. Review the confirmation. A Final thing retains its Final state and requires acknowledgement.

Import creates a new PNG and version-1 JSON descriptor under `assets/imported/`, preserving previous files. It updates the actual `data/things.json` file/animation declarations only when the source fingerprint and game identity still match. A late conflict retains output and reports recovery paths; refresh things and review before retrying. The declaration records the sheet, exact frame rectangles, FPS, loop and descriptor path. Verify runtime wiring separately: a declared sprite does not prove that the game plays it.

Images must be no larger than 20 MiB or 4096 pixels per side; videos no larger than 64 MiB or 4096 pixels per side. The browser must support the codec and report a finite duration. Video frames are sampled locally at up to 512 pixels per side; source frames share a 16 million pixel budget. Output frames are at most 256 pixels per side; imported sheets at most 4 MiB. Aseprite timing rounds to milliseconds. Cleanup is a visual aid; inspect small details and the loop seam before importing.

### Generating images in 2D Asset Studio

2D Asset Studio's **Image provider** sends your request to an image service such as OpenAI, which
bills your own account for every image; KAX does not charge for it. To set it up:

1. Create a key with the service (for OpenAI: platform.openai.com → API keys) and add billing credit
   there. OpenAI can ask you to verify your organization before its GPT Image models appear.
2. Paste the key into **Plugin Store → 2D Asset Studio → Settings → API key** and save. It is kept
   only on this machine and is never shown again. Leave **API base URL** empty for OpenAI.
3. In the studio's *AI & versions* panel, press **Check key**. It asks the service which image
   models the key can call. A key that is mistyped, revoked, out of credit or pointed at the wrong
   address is reported with the reason and what to do about it.

**OpenRouter** — a service that resells many companies' AI models under one key — does not offer
the image API 2D Asset Studio speaks, so an OpenRouter key does not work here yet.

**Sign-in status.** The *AI & versions* panel lists every image provider with its real state: a
saved key that the service accepted, a saved key it refused (with the reason), no key saved, or no
sign-in needed (the built-in placeholder). A saved key is only reported as working once **Check
key** has asked the service; the panel checks automatically when it opens.

**Your 即梦 (Jimeng) website login cannot be used**, and neither can any other account you are
logged in to in a browser. KAX signs in to a provider only with that provider's official API key
or official sign-in. It never reads browser cookies or website sessions. None of the supported image
providers offers an official app sign-in for its image API, so each one uses an API key.

即梦's official API is Volcengine (火山引擎). To get a key: sign up at volcengine.com and complete
real-name verification (实名认证). Then, in the console, open 火山方舟 (Ark) → API Key 管理, create a
key, and enable a Seedream image model under 开通管理. New accounts get a small free trial quota.
API use is billed to the Volcengine account, separately from 即梦 website points or membership.
2D Asset Studio cannot use a Volcengine key yet. Volcengine's image API generates images much like
OpenAI's, but it has no image-edit endpoint and takes different options, and KAX has not added or
tested support for it. A key or API base URL pointed at Volcengine or 即梦 is reported as not supported, and the key
is not sent.

Once the key works, **Image model** lists only the GPT Image models that key can call, best first, each with
its version, what it is for, and its price per image. The price comes from a table KAX keeps (the
services do not report prices), dated in the panel; a model missing from it shows "price unknown".

Every paid generation shows its **estimated cost** first and asks before it starts. To skip the
question for cheap generations, set **Ask before generations costing more than (USD)** in the same
Settings: a generation estimated at or below that amount starts at once. Empty or 0 asks every time,
and a model with no known price always asks. The estimate covers the image itself, at the larger
size the service may choose for an edit or animation; the prompt, and for an edit the image sent with
it, add an input charge on top. The agent's own `generate_image` and `edit_image` tools
ask in the chat instead, without an estimate.

### Turning an agent off

Claude, Codex and Gemini are plugins: open the **Plugin Store** and choose the **Agent** filter to
see them. Each is built into KAX and turned on for every machine, and each can be turned off with
**Disable** like any other plugin. While an agent is off on a machine, its chats cannot be started
or resumed there: the new-chat pickers show it as unavailable with the reason "Claude is turned off
in this machine's Plugins", and a start asked for some other way is refused with the same sentence.
KAX stops its running agents and makes their conversations read-only while keeping their KAX
transcripts readable. It pauses that provider's transcript discovery and live mirror tailers, and
does not offer the provider in model or new-chat selection. Programs started outside KAX keep
running independently. The agent's machine-settings page shows one disabled-plugin line and an
**Enable** button. Turn the plugin back on to resume chats and mirroring; nothing needs restarting.
These three cannot be
installed over from a file or the registry, because they update with KAX itself.

### Updating an agent

Open **Machine settings > Providers**, choose the agent, and press its **Update** button. Before
anything changes, a window shows the command KAX will run (`claude update`, `codex update`, or
`agy update`, using the executable the page shows) and lists the detected processes for that agent
with their version, working folder, and process ID. That includes
ones KAX did not start, such as a session in a terminal or an editor. The window also names each
KAX chat the update will stop. Press **Close and update** to go ahead, or **Cancel** to leave
everything running.

KAX then stops its own chats with that agent, closes every listed process and runs the update.
The window stays open and shows the update command's output as it runs, then what was closed. Unsaved work in those sessions is lost, and a reply that was in progress is cancelled. Each
chat stays in the list. Claude and Codex can resume their conversations on the new version.
An Antigravity session that has stopped requires a new chat. Only the machine's owner can update
its agents. For a remote machine, use its **Machine settings > Providers**.

### Restarting Codex's app-server daemon

Open **Machine settings > Providers > Codex** and choose **Restart Codex app-server
daemon**, then confirm. For a remote machine, open its own **Machine settings > Providers > Codex**; only its
owner can restart the daemon. KAX runs the selected Codex executable's managed-daemon restart
command. Connected Codex apps disconnect briefly and active work on that daemon may be interrupted;
KAX's own writable sessions use separate app-server processes. The panel reports completion or
the CLI's error, including when an older CLI does not support managed daemons. A timeout means
completion is unknown and the daemon may still be restarting.

### Inspecting tool activity

Expand a tool activity summary to see what ran. File changes appear one per row, labeled
**Created**, **Edited**, or **Deleted**. Rows show the filename; hover over it for the full path.
Expand a file row to see the filename and line counts above its diff. Each file opens independently.
Expand a **Viewed** image to preview it. Expand a command to read its full text and output;
hover over a tool row or its details to see any failure status.

### Browsing past chats

The chat list shows **All time** by default, ordered by recent activity. In the machine
switcher menu, choose **Last 7 days** or **Last month** to narrow the list; each machine remembers
your choice. Projects initially show ten chats (adjustable in that menu). Press the three-dot icon
below a project to reveal the next batch; hover over it to see how many more chats remain.
Restoring an older chat does not expand the list to reveal it. In NSH, focus moves to
the first newly revealed chat when you expand the list. If date filters hide every
chat, **Show all** clears the date filters for the affected machines. Hover over
a chat to see its folder, machine, and provider endpoint when available.

### Starting one

Press **New chat**, the first row in the sidebar, above **Projects**. It starts the chat on the
machine picked in the switcher at the top; there is no separate **+** beside the switcher any more.
Each machine in the menu shows its name on the first line and its badges and status on the second.
The menu also opens **Plugin Store** for the selected machine, followed by **Workspace settings…**.
Below the switcher, **Machine settings** opens the settings dialog for the selected machine.
To start one inside a project instead, press the **+** on that project's heading. The composer asks for three things: the **Folder** to work in, the **Provider**
(Claude or Codex), and optionally a **Model**. Underneath is **Approvals for this conversation**:

| Approvals | What happens |
| --- | --- |
| **Ask for approval** (default) | Every tool call waits for a person to allow it. |
| **Approve for me** | The agent's own reviewer approves what it judges safe. Only the rest comes to you. |
| **Full access** | Every tool call runs immediately. Nobody is asked, including you. |
| **Plan only** | The agent writes a plan instead of acting on it. |

When a new chat draft is restored after a restart, it keeps the approval mode you selected.
In NSH, open the shield menu to see what each mode allows. Unavailable modes
explain why they are disabled. A red shield means **Full access**. If a newer
daemon reports a mode NSH doesn't recognize, the shield shows a question mark
and the menu displays the mode's name.

**Approve for me** uses the agent's own reviewer: Claude's auto mode, or Codex's automatic review
(`approvalsReviewer: auto_review`). It is greyed out for Gemini, which has none. Like **Full access**,
only the chat's owner can choose it. In Codex it changes when the next reply starts, and leaving it
during a reply is refused for the same reason as leaving **Full access** (below).

A Claude chat started in **Full access** runs in Claude's own no-approval mode, so no approval
request is made and the chat shows only the tool calls and their results. Questions the agent asks you still appear. A
Claude chat switched to **Full access** after it started, or one whose machine runs the engine as
root (where Claude refuses its own no-approval mode), still asks behind the scenes and KAX
approves each request in the name of whoever turned approvals off. Those automatic approvals are
kept out of the chat at the default detail level; set **Settings > Appearance > Transcript
detail** to **Debug** to see each one.

A Codex chat in **Full access** runs Codex's own equivalent: approval policy `never` with the
`danger-full-access` sandbox, so Codex asks nobody and removes its own restrictions, including on
network access and `git commit`. Desktop launches still apply KAX's outer process sandbox.
Codex can change its own mode only when a new reply starts, so in a running chat:

- **Switching to Full access during a reply** takes Codex's own mode from the next reply. Until
  then KAX approves what the current reply asks for, as above.
- **Switching back to Ask for approval during a reply is refused**, with a message in the chat, because the
  running reply keeps the sandbox it started with. Wait for it to finish or press **Stop**, then
  choose **Ask for approval** again. The same applies while a Codex subagent is still working.
- **Switching back to Ask for approval between replies** restores, from the next reply, the sandbox the chat
  had in **Ask for approval**: Codex's `workspace-write`, never full access. If KAX cannot read
  your Codex configuration's sandbox settings, it uses `read-only`, which asks before any write (see
  [§7](#7-when-you-are-not-actually-asked-what-approvals-cover)). Subagents started while
  approvals were off are unloaded first, so they come back under the same rule when next used.

**Plan only** uses Claude's own plan mode; Codex and Gemini have none, so for them the row is
greyed out and says why. It is the strict way to have the agent propose before it builds, and the
same pill in a running chat's composer switches the chat into it or out of it.

The provider has to be installed on the machine you are starting the session **on**. If it is not,
the picker says **Not usable on this machine**. **Configure providers…** takes you to where KAX
finds each CLI, and the setup tutorial tells you whether it is installed, configured,
and answering a test message.

### Separate provider login accounts

The local CLI keeps several Claude or Codex logins in separate private homes. These are coding
provider accounts, separate from the relay accounts managed by `kax accounts`. Create one,
complete the vendor's own login, then select it explicitly:

```sh
kax provider-accounts create claude Work
kax provider-accounts login claude <the-printed-account-id>
kax provider-accounts select claude <the-printed-account-id>
kax provider-accounts list
```

Use `codex` instead of `claude` for a Codex login. Login opens the vendor's interactive flow on
this machine; KAX does not copy an existing login or receive its tokens. Your usual CLI home
and configuration are left alone. The commands use `KAX_CONFIG_DIR`, or an explicit
`provider-accounts --state-dir <path>`, to choose the same KAX state directory as the engine.

In NSH, open **Machine settings → Providers** and choose Claude or Codex. The machine owner
can create and retire accounts, refresh quota, and choose the login for future chats.
Follow the login instruction on the named machine. **Use ambient CLI login** clears the
explicit choice. To select a different executable, choose **Path**, then press Enter or
browse for a file. **Restart Codex app-server daemon** asks before interrupting active turns.

For a writable machine with Claude or Codex installed, **Update** first lists the command,
affected chats and running processes. Review the list and save your work before choosing
**Close and update**. The dialog shows output and reports processes left running. If the
machine has no CLI or you cannot update it here, the button opens the vendor’s install page.

In **Providers → Models**, use **Refresh** to ask the selected machine for the vendor’s
current list. A machine writer can add an ID and optional display name or set the
**Default model** for new chats on that machine. **Remove** changes the machine’s custom
list, while **Hide** affects only this device. Choosing **Let Claude decide** (or the
equivalent for another provider) clears the machine default without removing custom IDs.

Managed-account chats and provider tests currently require the standalone CLI engine without the
process sandbox. Desktop launches enable that sandbox by default and refuse managed accounts
before pinning or sealing them; scoped private-home refresh access is not supported yet. Select
`ambient` or an endpoint profile for sandboxed sessions. An ambient override cannot point inside
any reserved `provider-accounts` directory, including one in a different state directory.

Selection affects **future new chats in CLI-login auth mode**. Endpoint/API-token profiles
and settings-file auth modes keep their existing meaning. A running chat, a resumed chat and a
native fork keep their original account even when you change the default or restart the engine.
Legacy chats with no account pin keep the ambient CLI home. Select `ambient` to use your usual
CLI home for future new chats. The trusted local owner and verified machine owner over a relay
may launch or restart managed accounts. Collaborators keep their existing input rights on live
shared chats, but cannot start or restart a protected account. The owner-only provider **Test**
action and owner-started prompt enhancement use the selected login without local plugin tools.

After a managed account has been used, KAX refuses another manual login into that home; create
a new account for another identity. If KAX is interrupted during login, that account stays
reserved because the vendor login may still be running: retire it and create another account.
Other accounts and running chats remain available while the vendor login is open.
The vendor continues refreshing its own tokens. You can run
`kax provider-accounts retire claude <id>` to remove an account from future selection.
**Retirement retains its credentials and history so existing chats can resume. It is not logout
or credential erasure.** As with ordinary CLI logins, the OS account owner can modify its own
files outside KAX, and anyone you allow to control an agent can direct its tools.

Managed accounts cannot be combined with binding-specific credential, endpoint, home or CLI
argument overrides. Claude uses its own config directory; Codex uses its own `CODEX_HOME` and
file credential storage. If policy prevents that storage or a pinned home is missing, KAX
reports the failure rather than switching accounts. Keep `provider-accounts/` with your KAX
state backups; on macOS Claude may additionally keep its directory-scoped login in Keychain.

In **Machine settings › Providers › Claude/Codex › Coding-provider accounts**, the machine owner
can create, select or retire accounts. Login itself stays in the local vendor-owned CLI flow on
the named machine; use the displayed command and match the daemon's state directory. Interrupted
login and first-use seal status appear beside each account. These private controls and readings
are not shared with collaborators or observers.

Each account can show its last native quota measurement, usage windows and reported reset times.
Readings older than five minutes are marked stale. **Refresh quota** asks a running KAX session
pinned to that account; it never starts a paid turn or reads credentials. If no matching session
is running or its provider cannot report quota, the controls show the reason and preserve the
last reading. A reset time is the provider's report, not confirmation of replenished quota.
Choose an alternate account with **Use for future chats** explicitly. Exhaustion never switches
accounts or retries work automatically. The current session's
[context and provider limits](#reply-language-and-long-conversations) remain available too.

### Enhancing a prompt before you send it

When a machine has **Prompt enhancement** switched on, the composer shows a sparkle button beside
Send (shortcut **⌘⇧E** on macOS, **Ctrl+Shift+E** elsewhere; rebind it under **Settings ›
Keybindings**). It rewrites your draft into a
clearer, more complete prompt for the agent. It keeps your intent and your language, and copies
code, file paths, line references and @-mentions exactly. It does not add requirements; if
something important is unclear, it adds a line asking the agent to confirm rather than guessing.

The rewrite **replaces the draft for you to review. It is never sent.** Edit it, send it, or press
the undo button beside the sparkle to get your original back. While it runs, the sparkle turns into
a spinner; press it again (or the shortcut) to cancel, and your draft stays as it was. Drafts over
20,000 characters are enhanced from their beginning only, and the composer says so.

It runs **on the machine the chat is on** (a new chat's target machine, or the session's machine),
with that machine's own provider sign-in, so it spends that machine's provider credits. It leaves
no chat behind: nothing appears in your session list, and nothing is saved to the provider's own
history.

To set it up, open the machine's settings and go to **Prompt enhancement**, next to Providers:

- **Offer Enhance prompt in the composer** switches it on for that machine.
- **Provider** and **Model** choose what rewrites the draft: Claude or Codex, and one of the models
  that machine offers for new chats (for example `claude-sonnet-5`), the provider's default, or a
  **Custom model id**.
- **Custom instruction** is added to the built-in instructions, for example "Always write the
  prompt in English".

Only the machine's **owner** can change these settings. On a shared machine, the owner and
**collaborators** can use Enhance prompt (it spends the owner's credits the way starting a session
does); **observers** cannot, and do not see the button.

### Reviewing a plan before starting

Use the lightbulb beside Send to review a plan for **one message** in a new-chat draft or an idle,
writable chat. Enter your task, enable **Review next plan**, then Send. The request
runs in an isolated assistant turn; it does not start a chat or send anything into your working
session. The Markdown card offers **Approve and start**, **Make changes**, and **Cancel plan**.
Only Approve sends the original request together with the approved plan. Make changes generates
a new revision and requires another explicit approval. Cancel preserves the original text and
held attachments. Attachments are uploaded to the working folder only after approval.

Plan assistance currently requires **Claude** selected and enabled in that machine's **Prompt
enhancement** settings, with a recent Claude CLI supporting `--safe-mode`. The working chat may
use another provider, including Codex. The card names the assistance provider and model, which
can differ from the working chat. An older daemon, unsupported provider, missing configuration,
provider error or incomplete result shows an unavailable/error message and starts no work.
If assistance is unavailable, review stays armed; turn the lightbulb off to send normally.
It uses the machine's provider sign-in and credits. The custom prompt-rewriting instruction is
not used for plans.

This is a plan of the **written request only**: the isolated assistant has no tools, repository
access or attachment contents. Describe any context it needs in the request and review assumptions.
Requests and revisions are limited to 20,000 characters, and generation times out after 120 seconds.
Oversized input is refused rather than shortened. Plans stay in this mounted composer; unmounting or closing it, or relaunching does not save a pending review. Changes to the request, target,
attachments, assistance configuration or write access invalidate approval.

The existing **Plan only** permission mode remains Claude's native session mode. Approving this
one-message review does not change the working session's permission mode or grant tool permissions;
if you selected Plan only, the approved message still runs in that native mode.

### Reading what the agent did

In NSH, open **Split Editor** to see the chat’s subagents, including those
that have finished. Choose a file on the chat’s machine to open it beside
the conversation. **Search all chats** works even before you open a chat.

Markdown files open in **Preview**. Choose **Source** to edit, then return
to **Preview** to check changes before saving. Links to a specific line open
the source. The two-column layout uses the same tab for both views.

In NSH, hover over a GitHub issue, pull request or commit link in a reply to
preview it when the chat machine has the GitHub preview service enabled.
The preview uses the item URL without query parameters or fragments. Clicking
opens the original link. If a link label names a different site, NSH shows the
destination beside the label.

Code blocks in chat replies and Markdown documents have a **Copy** button. It copies the
block's plain code, including indentation and blank lines. **Copied** appears only after the
clipboard accepts it; if copying fails, select the code and copy it yourself.
The copy status clears when the agent changes that block. NSH shows **Copy requested**
when the platform cannot confirm a clipboard write.

![A code block with its Copy button](images/markdown-code-copy/light.png)

On macOS, Linux and unsandboxed Windows hosts, a completed assistant reply's single-line `sh`, `bash`, `zsh` or `shell`
block also offers **Run** in a live local SDK session. It runs only when you click, in that
session's folder. macOS and Linux use the host's default shell. Windows chooses Git for Windows'
Bash (machine installation, then user installation), or system Windows PowerShell without a profile
when Git Bash is absent. The fence label does not translate the command; use syntax that shell accepts.
The displayed exit code is the shell's status. PowerShell normally reports `1` for a failed native
command; use an explicit `exit $LASTEXITCODE` when its original native code is needed.
Windows requires the daemon's sandbox to be explicitly off: the current sandbox runtime does not
preserve PTY handles, so a sandboxed Windows command refuses. **Stop** ends the process group
on macOS/Linux or the command's Windows job, **Run again**
starts a new run, and **Command output** unfolds the retained output. **Open terminal** opens
that same command, with keyboard input while it is running; closing the view leaves it running.
The Copy button still copies the original command.

In NSH, the controls appear below a top-level code block once the reply settles.
If a connection drops before the engine replies, use **Check status** to
reconnect to the original command. Reconnecting does not run it again.

![Reply commands on a Windows host, with completed output and Stop for a running command](images/windows-reply-commands/light-1280.png)

A command that exits normally (including a nonzero exit code) submits its result once to the
agent, waiting in the ordinary input queue if the agent is busy. The transcript labels and folds
that result. Stopped commands do not submit a result. A session that ended or changed bindings
before completion refuses the result. After a connection drop, **Check status** reattaches the
existing run; an unacknowledged start cannot be run again until its status is known. See the
[reply-command limits](known-limitations.md#commands-run-from-replies).


Each command, file read, edit or search the agent makes shows up in the chat as one short line, for
example "Ran cargo test" or "Read src/App.tsx". A spinning icon means the command is still running,
and a failed one says so in red, with its exit code when the tool reported one. Click a line (or
press Enter on it) to see the full command, its output and how long it took. Long CLI output wraps
to the width of the chat and scrolls within its own box.
A burst of calls in a row collapses into a single "Ran 3 commands" line that opens the same way.
Codex calls wrapped in `exec` show the contained activities, such as file edits and commands,
with the original script and result available when expanded.
Polling a running command or sending it input updates the original command line. Open that
line to see the combined output and final exit code.
In Codex chats, commands with a matching native record appear once, with their output and status
on the command row. The full count is shown by default, with the number highlighted. Expand the
group to browse a long list without scrolling the chat.

NSH skips the extra **Used exec** row when it can match a successful Codex
batch to the commands and output already on screen. This includes batches that pass the
commands as a list. If a command fails, a result
is missing or the batch prints additional text, the wrapper stays available.
Changing the app language updates the composer, approval menu, command labels
and history previews in place.
Commands and their output stay in the original language.

Completed rounds stop animating tool calls even if their final result wasn't recorded. JavaScript
tools count as commands and show their activity title; expand a row to inspect the script and output.
Completed Codex rounds use the duration Codex recorded when available.
Hovering a session row replaces its status dot with the provider's logo. The logo animates
while that session works; moving away restores the status dot.
The logo keeps spinning between tools in a running turn and stops while the
agent waits for approval. In provider settings, it reflects work on the selected machine.
In both Tauri and NSH, thinking appears only at the bottom of the conversation while the agent is reasoning. It disappears when reasoning stops and is not saved as a transcript row. Tool group headers describe the work performed. New replies reveal progressively. Reopening a chat shows saved replies immediately. Turn on reduced motion to skip the animation for new replies too.
Opening a file edit shows a framed diff with its project-relative path and line counts.
In supported languages, syntax highlighting follows multiline comments and strings across visible lines in the diff and its hover preview.

#### When a step gets stuck

The line under the last message says what the agent is doing now ("Running sleep…") and, past a
minute with nothing new at all, how long it has gone without progress: **no progress for 12 min**.
Any output counts as progress, including thinking and a subagent's work, and a chat waiting for you
to approve something is never called stuck.

When a step has made no progress for longer than the threshold (10 minutes unless you change it), a
notice appears under the line, and a desktop notification is sent as described in
[Being told when a session needs you](#being-told-when-a-session-needs-you). It names the step, or
the tool call that finished last if the agent went quiet after it. Two buttons:

- **Interrupt and continue** stops the turn and sends the agent a short message, in your own name,
  saying the previous step made no progress and asking it to carry on, checking first whether the
  step actually finished. The interrupted turn reads as cancelled, not failed. Anything already in
  the queue goes with it. In a chat running in a terminal the button is **Interrupt** and only stops
  the turn; type the next message yourself.
- **Keep waiting** hides the notice for one more threshold.

Set the threshold, or turn this off, in **Settings › Notifications › Warn when a step makes no
progress**. It works for Claude and Codex alike, and is per device.

A time divider appears between prompts more than an hour apart or on different local dates.
The history rail shows one dot per prompt, including a session with only one round, with a minimum
gap between the dots and the chat. A transcript loaded mid-reply also has a dot for its opening work.
When the original question is missing, the preview says **No prompt loaded**.
For a dated prompt, the preview includes the elapsed time if the end time is known.
Space for the rail stays reserved while history loads, keeping the chat and composer width stable.
In NSH, open **Show the work** on an earlier round to load its original messages and tool
results from the selected machine. The control stays at the top as you scroll through a
long reply. Expand a group of tool calls, then select an individual command to see its
input and output. You can copy code blocks from either the preview or the expanded answer.
If the read fails, choose **Retry**. Earlier rounds are
read-only: old approval requests cannot authorize new work.
Opening a session shows its newest rounds and their final replies first, then fills in the
older history dots. The rail includes rounds outside the initial replay window, even when a single
round contains thousands of tool calls. If the transcript changes while older rounds are loading,
the client keeps the visible rounds on screen and reloads the history index from the newest page.
When an online machine has a WebRTC connection, round index replies can use it even if they
need to be split into smaller messages. The encrypted relay remains the fallback.
Online machine connections can reuse an unexpired account credential. Sessions can load through
the relay while the direct WebRTC channel connects in the background.
An online workspace can use scoped loopback for a daemon on the same desktop after relay
admission. It keeps the workspace identity and permissions. Live session events prefer an
available direct channel; relay fallback stays available for older, mixed, or disconnected clients.
Expanding a round automatically fetches all of its original messages and tool output from earliest
to latest. A spinner stays visible while a long round is loading; no manual paging link is needed.
Long prompts and replies may initially show a preview; expansion loads the original text. Navigation
mounts a small group of rounds around the selected dot.
Sessions without a readable transcript, or on an older engine, use replay and history paging.
Replay matching also handles older transcripts whose timestamps must be synthesized.
File-edit and image summaries derived from tool output appear once that round's details are loaded.
Completed Codex rounds can show their edited files in first-edit order without opening the work.
Pasted images in mirrored Codex prompts can be previewed when their files are still available on
the session's machine and the viewer has permission to read them.
Finished rounds fold their intermediate work while keeping the answer visible; a mirrored Claude or Codex turn folds
when its transcript reports completion. Session and compaction summaries stay expanded as markdown
in the conversation, without a tool-call frame.

Every turn **you** send is marked with the time you sent it, centred above your message: `14:32`
for today, `Yesterday 14:32`, `Tuesday 14:32` or `Sep 27, 14:32` further back. The agent's own
messages carry no time — the line above the answer already says when the turn ended — and only your
turns after a gap of more than an hour, or the first of a new day, are marked.

A turn that changed files ends with an **Edited N files** card. It shows the lines added and removed
in the turn, and the same counts for each file. The first three files are visible by default;
**Show X more files** reveals the rest. **View changes** opens the full diff in the **Changes**
tab. Hover a file in the card for a chat-width preview, or click it to open the diff at that file.
For positioned Codex edits, the counts reflect the net line changes rather than counting the
same line again each time Codex revises it.

With the GitHub plugin enabled, hover or focus an issue, pull request, or commit link to
`github.com` in a chat to see its title and other available details. Clicking still opens the
original link. The machine looks up details using its GitHub CLI credentials and the plugin's
sharing settings.

The card counts and lists the files in the chat's **workspace**: its folder, plus every worktree of
its project. A chat started in a subfolder also includes the rest of that repository.
Each path is shown from the top of its own checkout. When a turn edits several
checkouts, their files are grouped by location. Hover the card or preview header to reveal its
location badge. With the Git plugin enabled, the badge distinguishes branches and linked
worktrees and shows the actual branch when known. Only linked worktree badges have a tooltip,
which shows the worktree directory.
Each file name is coloured by
what that turn did to it: green when it created the file, yellow when it edited or renamed it, red
when it deleted it. Files outside the workspace — a config in your home folder, a scratch script —
and files the checkout's version control ignores (build output, a `.gitignore`d log) sit under a
folded **N other files** row, marked **temp** or **ignored** where that applies. A file is not
folded just because its name starts with a dot: `.github/` is real work. The Changes tab still shows
every file. The
menu at the top of the Changes tab switches between the last edited turn, earlier turns, and the
whole chat. In a Git checkout it also offers uncommitted, unstaged, and staged changes, recent
commits, and a branch comparison. The **Branch** view lets you search for either side of the
comparison without switching the checkout. An edit in the chat shows the same thing for one change:
open its line to see the change as a
small diff, or use the panel button on the line to open just that change in the Changes tab. The
counts add up each edit the agent made, in order, so a line edited twice in one turn
counts twice. Anyone who can read the chat can see these diffs, including a viewer of a shared
machine. They come from the chat itself, not from reading your files.

When the agent hands work to a **subagent** (Claude's `Agent` tool, Codex's `spawn_agent`), its line
has an open icon at the right. Click it to open that subagent's own conversation in a tab beside the
chat: the instructions it was given, the tools it used and its answer. The tab's header names the chat
that started it, with a link back, and says whether it is running, completed, failed or was
cancelled, and for how long. While one runs, its header offers **Stop** and, when the agent supports
it, **Send to background** (so the parent's turn carries on without waiting). Observers of the chat
do not get either.

In NSH, the open icon appears when the machine lists the child session. Opening the tab
keeps the tool's details expanded or collapsed as you left them. **Refresh** reattaches
to the child. **Ask the parent** adds the addressed request before any text already
in your draft, ready for you to edit.

When an open subagent's provider accepts direct child input (advertised via `canInput: true`, such
as Codex multi-agent v1 — including between turns while the child thread remains open),
collaborators on the parent chat see a compact message bar at the bottom of the subagent's tab to
send a message directly to that child. When the provider does not accept direct child input (such as
Claude, or Codex multi-agent v2) — or once the child thread closes, the parent ends, or you are an
observer — the tab stays read-only and its header offers **Ask the parent** instead: it
opens the parent chat with a message already drafted in its composer, addressed to that subagent by
name and id and naming the tool the agent uses to reach it (`SendMessage` for Claude, `send_input`
for Codex). Write what you want the subagent to hear after it and press Send - nothing is sent until
you do. The action is greyed out, with the reason on hover and for screen readers, when the parent
chat has ended, when another program outside KAX is running it, or when you are an observer there.
Subagents never appear as chats of their own in the sidebar; their state lives in the **Summary**
card, and in the row below.

When the agent starts an agent **in the background** and carries on, a line appears under the last
message: "Waiting for N background agents to finish". Open it to see each one — its status, how long
it has run, and its token use — stop one, or open its own tab. Anyone who can read the chat can read
its subagents.

#### Session-to-session communication

An owner-started session on this machine can reach another session on the same daemon through
KAX's built-in `kax` MCP server (and clients can manage grants directly through
`session.peer.grant`, `session.peer.revoke`, and `session.peer.send`):

- **`kax_session__list`** (read-only) lists other non-subagent sessions in the same binding, each
  session's current peer access grant (`read`, `write`, or none), and the calling session's hop
  depth.
- **`kax_session__fork`** (default, non-mutating **fork mode**) asks your approval in the calling
  chat, then forks the target session with the requested follow-up prompt without mutating the
  original session. The forked child starts with **zero** peer grants and inherits `hop + 1`.
- **`kax_session__message`** (**write mode**) injects a message directly into a live non-terminal
  target session with daemon-stamped `session:<callerId>` attribution (`fromSessionId` and `hop`).
  Write mode is unconditionally refused unless you explicitly granted `write` access for that
  caller→target pair first, and still asks your approval in the calling chat before sending.

Both modes are **fire-and-forget** (the caller receives the forked session id or acceptance rather
than the target's reply) and enforce a hard loop-safety cap of **4 hops** across forks and writes.
Typing a direct human message into a session resets its hop counter for subsequent human-initiated
turns.

#### Background tasks

Work the agent started that goes on without it is listed under the last message, so you can see
whether "the image is done yet" without asking: **Background tasks: 1 running · 1 done**, with one
line per task underneath (click the summary to fold it). Two kinds of task are listed:

- a **command** Claude runs in the background, such as a dev server, from when it starts until it
  exits;
- a **plugin job** started through a plugin's tools: an Asset Studio image generation or edit, an
  Unreal build, cook, test run or audit.

Each line says where the task stands: **queued**, **running**, **stuck**, **failed** (with the
plugin's reason) or **done**, and how long it has taken. A plugin job's status is what the plugin
last told the agent, so it is only as current as the agent's last check. A job is **stuck** when its
plugin says it stopped responding, or when nothing has been heard of it for the threshold set in
**Settings › Notifications › Warn when a step makes no progress**; a long build the agent keeps
checking on is running, not stuck. A background command is never called stuck. Finished tasks stay
listed until you send your next message; tasks still going stay after it, except one that was
already stuck when you wrote, which is dropped then (it reappears if the agent checks on it again). Background agents are
listed in their own row, described above.

With notifications on, a plugin job that finishes, fails or gets stuck also sends a desktop
notification (see [Being told when a session needs you](#being-told-when-a-session-needs-you)). A
background command does not notify on its own: when it ends, the agent takes a turn over it, and
that turn's end notifies as usual.

### Video references

Paste a video file, drop it onto the message field, or choose it with the paperclip in a new or
existing chat. Each file is limited to 32 MiB. The card shows a local player, the original filename
and byte size. Playback depends on the browser's codecs; an unavailable preview does not prevent
sending. In NSH, choose a folder before dropping a file into a new chat. The composer
accepts drops only while you can attach files. Send stays disabled
until the files finish loading. Discarding the draft also cancels pending attachments. Remove a card to
discard an individual file before sending. Attachments do not survive closing the tab.

Send saves the original bytes under `.kax/attachments` in the chat's working folder on its
machine, then includes that path, the original filename and size in the prompt. The original file
on your computer is unchanged. KAX sends a file reference, with no native video input or
extracted frames, to every agent, including Claude and Codex. Ask the agent to use its available
tools to inspect the clip or extract frames. A playable preview does not mean the agent can watch
the video. Video URLs pasted as text remain links; download a clip to attach its bytes.

In NSH, use the paperclip to choose a clip. The native player uses a temporary local copy
while the preview is open. Removing the clip or sending the message releases that copy.
If your system cannot play the format, you can still send the file.

In NSH, messages containing only attachments still appear in the transcript. Click a
file with retained bytes to choose where to save it, or click a path to open the file
on the chat's machine. When an attachment wasn't kept, its label explains why.

### Images in the chat

Images are drawn in the chat itself: a picture you attach, an image the agent puts in its answer,
and the images a turn produced (a file it wrote, an image it generated, a screenshot a tool
returned). The images a turn produced are also collected as thumbnails at the end of that turn.
When an answer shows several images one after another, with only blank lines or line breaks
between them, they sit side by side and wrap onto the next line when the chat is too narrow. A video
among them keeps its own player. Click an image to see it larger over the app. Use the arrow keys to move
between the images in that row (or the turn's thumbnails), and Esc or a click outside to close.
Choose **Open in new tab** on an image or in the larger view to keep it open in a Kax tab.
The larger view places its toolbar below the desktop window controls.

In NSH, hover over a thumbnail or open the larger view to find **Open in new tab**.
Click the picture in the tab to switch between **Actual size** and **Fit to window**.
The tab keeps the version you saw, even if the agent replaces the file. Image tabs
are not restored after you quit the app.

In NSH, open a PNG, JPEG or WebP file from a writable chat in a registered
folder and choose **Comment** in its image tab. Write your request and review
the image and destination. **Stage for review** saves a PNG under
`.kax/attachments`. Cancelling after that can leave the PNG on disk.
**Prepare unsent draft** places the reviewed text and path in the empty
composer of the original chat. You can edit the draft before pressing Send.

An image stored on the machine is read from that machine with your own access. If your role on a
shared machine does not let you read that file, you see "No permission to read this image" in its
place. If the file is not there, the tile shows the full path it looked for. An image hosted on a
website is not fetched until you click to load it, so a web address in a chat never contacts that
site on its own.

### Links and file paths in the chat

In NSH, right-click a reply or code block to copy selected text. With nothing selected,
**Copy** takes the reply or just the code block you clicked. Text fields also offer
**Paste** and **Select All**. Masked fields disable **Copy**.

A web address in a reply opens in your browser. The link ends at the first space, Chinese
character or Chinese punctuation mark, or `*`, so `**http://127.0.0.1:56885/**，方向键走` links only
`http://127.0.0.1:56885/`. To link an address that contains Chinese, the agent must write it as
`<https://…>` or `[label](https://…)`.

If a Markdown link names a different file from the one it opens, NSH shows the destination
beside the label. For example, `[README.md](docs/actual.ts#L42)` appears as
**README.md (docs/actual.ts#L42)**. A matching filename can still stand in for its full path.

A file path in a reply is underlined once the session's machine confirms the file exists. A
relative path is looked up first in the chat's working folder, then in the project's folders. A
candidate that climbs above the filesystem root is skipped. Paths written right against Chinese
text, such as `见games/a.gif里`, are found too. Windows paths work
with either slash (`C:\Users\me\.tools\a.png` or `C:/Users/me/.tools/a.png`), and the backslashes
are kept, so a folder like `\.tools` stays `.tools`. Click a path to open it: an image opens in a
Kax tab, and any other file opens in Kax's editor.

Hover a path, or tab to it, and a small toolbar appears above it with four buttons:

- **Open in Kax** does the same as clicking the path.
- **Show in folder** opens Explorer (Windows), Finder (macOS) or your file manager with the file
  selected.
- **Open with default app** opens the file in the program your system uses for it.
- **Copy path** copies the full path.

In NSH replies, right-clicking a verified file name also opens this toolbar.
On relay connections you can open the file in Kax or copy the path; the two
actions that launch a local application are unavailable.

In NSH, `~/` in a reply file link means the home directory **on the chat’s machine**.
If that machine returns only shared folders, the path stays plain text. An arrow (↗)
marks a verified file outside the working folder and known projects and worktrees.
If the machine then refuses to open it because it is outside the allowed folders,
the machine owner can choose **Register folder as project**. Check the folder shown
first: this registers the whole folder on that machine, then retries the same file
and line.

Video tiles backed by a file also offer a file toolbar on hover. For images, use the right-click
menu for file actions such as **Open in Explorer** when the original is on this computer.

**Show in folder** and **Open with default app** work only in the desktop app, only for a chat on
this computer, and only for a file inside the chat's project, one of its worktrees or the chat's
working folder. For a chat on another machine, or on this machine reached through a server, the two
buttons are greyed out and their tooltip says why. In a browser they are not shown.

Opening a program, script, installer or shortcut (`.exe`, `.bat`, `.cmd`, `.ps1`, `.sh`, `.app`,
`.command`, `.js`, `.vbs`, `.msi`, `.lnk` and similar, or a file marked executable) with its
default app runs it. Kax asks first. Choose **Run it** to go ahead, or **Show in folder instead**.

An animated GIF plays in the chat with controls like a video's: play and pause, a seek bar that
steps one frame at a time with the arrow keys, a loop button, and a button that opens it larger.
The loop button starts on if the GIF itself loops. If your system is set to reduce motion, GIFs
start paused on their first frame. A GIF that is a single still picture is shown as a plain image.

In NSH, use the controls under a GIF thumbnail to pause, seek to a frame or change
looping. Select the picture to open the original GIF in the larger image viewer.

A video the agent puts in its answer the same way, as `![playtest](out/playtest.mp4)`, plays in place: MP4, WebM, MOV, M4V and OGV files are
recognised, the player has the usual play, pause, seek, volume and full-screen controls, and the
loop button on the video repeats it. Nothing plays until you press play. A video whose format
your system cannot decode says so in its place.

In NSH, an embedded video plays from a temporary local copy of the file read from the
chat’s machine. Use **Loop** on the player to repeat it. Available playback controls
depend on your desktop. External media appear as links. Videos are limited to 64 MiB and
images to 16 MiB. Each embedded image opens in its own viewer.

The agent does not have to embed a video for you to watch it. When a message just names a video
file, as a path in a sentence ("saved to out/playtest.mp4"), a path in inline code, or a link
such as `[playtest](out/playtest.mp4)`, the words stay as they are and a player appears below the
paragraph, list or table that names it. Relative paths are found the same way file links are,
against the session's folders, and Windows paths work too. Each file gets one player per message,
none if the message also embeds it, and after three players the rest wait behind a "N more
videos" button. A player only appears once the file is confirmed to exist, so a path the agent
mentions before writing it, or only as an example, shows nothing extra; it appears once the file
is there. The video is read only when it scrolls near the screen, and one that cannot be read or
played says so in a single small line. Paths inside fenced code blocks are left alone, and links
to videos on the web stay links: the chat does not download anything from the internet by itself. An image or video larger than 64 MB is not shown in the chat; open it from
the file explorer instead. If the engine on that machine is busy or stuck, the tile says the engine
did not answer in time, and **Retry** reads it again once it responds.

### Branching a chat into a new one

In NSH, hover over a prompt to see its actions. Hover over the time beside
those actions to see the full date and time in your local time zone.

Hover your message or its action area to reveal its sent time, **Copy**, and **Branch in new chat**.
Keyboard focus also reveals the actions; on touch devices they remain visible. Response actions
remain visible, with tool-use count and completion time revealed on hover or focus.
The response header is separated from the prompt by a fixed gap on desktop, so revealing the
message actions does not move the chat.
The compact response header shows the provider, recorded model and reasoning effort when available,
and how long the response took. Provider icons animate while the agent works (unless reduced motion
is enabled). Response-header icons also animate while their session is working.

To try another direction without losing the one you are on, branch the chat. Under the agent's
answer, press the **Branch in new chat** icon (next to **Copy**). To branch from the latest
message, use **Branch from here** in the chat's **⋯** menu (at the right end of its title bar, after
**Split Editor**). Under one of your own prompts,
the same icon branches from just before that prompt and puts the prompt in the new chat's message
box, so you can edit it and send it again. The chat you branched from is not changed.

The dialog starts with the source chat's own machine, provider, model and folder, and you can
change any of them. You can also type a follow-up for the new chat to start with. The line under
the controls tells you what will happen:

- **Same provider, same machine** (and, for Claude, the same folder): the conversation continues
  natively. Claude Code resumes the conversation cut at that message, and Codex forks its thread
  at that turn. The new chat has the history as its own.
- **Another provider or another machine**: the conversation up to that message is carried as a
  transcript in the new chat's first message. It includes what was said, plus a compact list of the
  tool calls and their results with file paths kept. Very long conversations are shortened,
  oldest turns first, and the new chat's header then shows a warning icon.

The new chat's header says **Branched from** and names the chat it came from; click it to go back.

In a new NSH chat, hover over an unavailable provider in the model menu
to see why it cannot be selected. The explanation follows the app language.
Any diagnostic from the machine appears in its original language.
In the effort panel, hover over the model to read its full name. Reset
returns to the model's default effort. Screen readers announce the
selected effort and its explanation as you adjust the dial.

To switch a KAX-managed chat to another provider, open its model and effort popup, click the
provider and model button, choose a provider, then choose its model. Confirming the warning opens
a **fork draft**. No destination agent or provider session starts until the first message is sent.
The draft stays subscribed to the original chat, including new replies and history, until Send.
Closing an unsent draft discards it without affecting the original. Mirrored sessions cannot change
model or provider; take over the conversation first if you need to manage it in KAX.

In NSH, the fork draft replaces the composer beneath the original conversation.
If the machine stops listing the draft’s model before you send, the picker
returns to **Default**. Once the machine receives a launch request, retries
of that request keep the same model choice.
Choose **Send** or press Ctrl+Enter (Cmd+Enter on macOS) to create the fork. To change
credentials without forking, pick a configured profile under the current provider.

On Send, KAX stops the original agent, reads its latest history, and creates the new provider
session in the same folder with the chosen model. The original is marked **Suspended**, with the
reason **provider switched**, and its composer is locked. Click the locked composer and confirm
**Resume chat** to unlock it; its provider restarts on the next prompt. The two chats then have
independent histories. The fork relationship and suspension are saved by the daemon and survive
reconnection and restart. If the daemon cannot read its session metadata, sending stays blocked
until database access is restored and the daemon restarts. This does not create a worktree.

Cross-provider handover carries a delimited conversation as context, including tool arguments,
results, errors, file paths and compaction summaries. Destination instructions and approvals apply;
source system instructions, provider configuration and private reasoning are not imported. Content that exceeds the
handover budget is marked and the draft warns you. Closing an unsent draft discards it. If creation
is still awaiting a reply, the saved draft keeps its request identity; selecting the same provider
from the source chat reopens it. If a session was created but sending failed, retry uses that session.
After an interrupted send or client restart, open the created chat before retrying: the message may
already have arrived. The draft retains your text and offers both actions. Deferred handover context
is saved on the machine until the agent accepts the first input.
Branching needs read access to the source chat and permission to start chats on the target
machine. If a machine is shared with you read-only, you can branch its chats onto a machine where
you can start chats, but not onto that machine itself.

### Keeping the working machine awake

While a KAX-managed agent turn or a managed plugin service call is running, the engine requests that its own machine avoid
automatic idle sleep. The request belongs to the engine, so it also covers remote work when
the desktop app or browser disconnects. It does not keep the screen on. Several working chats
and plugin calls share one request; it is released within about a second after the last work finishes, fails,
stops, or waits for a permission or question answer. A new turn requests it again. Engine
shutdown or process death releases the OS request too.

macOS uses a native idle-sleep assertion; Windows uses a system power request. Linux needs
`libsystemd.so.0`, logind and permission to block idle/sleep without an authentication
prompt. The daemon owns logind's inhibitor file descriptor directly; it starts no helper process. If unavailable, work continues and the engine log reports **keep-awake unavailable**;
it retries at most once a minute during the same active turn. Read `kax daemon logs` to
check failures. This is a best-effort OS request: explicit sleep, closing a laptop lid, critical
battery actions, administrator policy and shutdown can still suspend or end the work.

Asset Studio generation and UI Studio runtime capture keep their request through background
work and cancellation cleanup, even after the start call returns or the viewer disconnects.
Their service reports activity every five seconds. A missing heartbeat releases background sleep
prevention after fifteen seconds and logs a warning; a fresh heartbeat can recover it. One
continuous period of background activity holds for at most six hours. Reaching that limit releases the request
and logs a warning while the existing job continues. Service exit, disable or restart releases
its request; an old service cannot release a replacement service's work.

Durable Unreal build, test, asset, audit and Insights runs start a native helper that owns the
exact runner it launches. Its request survives a service or engine restart and ends when that
runner exits, including after cancellation cleanup. It releases after six hours without stopping
or repeating the work. Unreal Build shows a warning while a run is active if sleep prevention is
disabled, unavailable, expired or no longer reporting. Older engines can still run these plugins
without sleep prevention. Check the existing run before retrying a run whose status is uncertain.

To opt out, set `KAX_KEEP_AWAKE=0` in the engine process environment and restart the engine.
New plugin runners inherit this choice; existing detached runners keep the choice they started
with. An idle chat, a scheduled loop waiting for its next turn, a mirrored external session or an
open terminal does not hold the machine awake. Arbitrary external plugin jobs need explicit
activity integration. Preview console floods and CPU/memory pressure are outside this feature.

### Rewinding a conversation

Hover an earlier user message in a managed Claude or Codex chat and choose **Rewind**. The preview
shows the original prompt and the number of recoverable attachments and later inputs. Confirm
**Stop and recover draft** to stop the original agent and suspend that chat. Its history remains
available as an audit record. **Project files stay as they are unless you select files in the preview.**
On macOS, Linux, and Windows, new managed turns capture bounded before/after checkpoints. The preview offers
eligible paths individually, unchecked by default. Paths changed outside recorded answers are
disabled; excluded paths are kept. Selecting an added file removes it, while selecting a modified
or deleted file restores its earlier bytes when its original parent directory still exists.
Missing parent directories and unsupported access settings disable the affected paths.
Unselected paths and unrelated files are kept. Stop other agents and editors before restoring:
changes made by an editor during an answer cannot be distinguished from that answer's changes.
Managed launches wait and new chat inputs are refused while file restoration is active,
including chats in other folders.
Missing checkpoints leave file restoration unavailable without blocking conversation
recovery.
Each file scan has a two-second work budget. A scan that exceeds it leaves an incomplete
checkpoint, so affected rewind previews keep files and explain that a completed checkpoint is missing.
If the app cannot save its recovery reference, it refuses to stop the original chat; free storage
and retry.

The recovery opens as an editable, unsent draft with the original provider, model, folder and
permissions. No continuation starts and no recovered attachment is written until you choose
**Send**. That action creates a native continuation from before the selected prompt, stages its
recoverable media, and sends your edited prompt. Each accepted send reveals the next recovered
input for review; later inputs are never sent automatically. The original attribution is shown
as context, while a resubmitted message is sent by you. **Finish recovery** discards the saved
recovery after you have reviewed every input.

Recoveries are saved by the machine and survive reconnecting or restarting the app or engine.
In NSH, reopen **Recovered rewind draft** above the original chat's composer.
Use **Retry recovery** to retrieve the saved conversation and media from that machine.
Choose **Open created chat** to check a continuation before resending an uncertain input.
Retry a lost reply using the saved draft. If a send's outcome is uncertain, inspect the created
chat. Choose **Mark input delivered** if it arrived, or **Prepare another send** to enable an
explicit retry that may repeat the message. A recovery reference saved before a cancelled
confirmation asks for confirmation again; reopening it does not stop the source automatically.
Discarding a recovery does not resume the original: use **Resume chat** on
its locked composer when you want to continue it. Resuming never repeats an earlier rewind.
A failed file restore may already have completed some selected paths. Retrying its saved
operation resumes the same selection, preserving completed paths even if you subsequently
edit them. Displaced originals remain beside their files as hidden `.kax-rewind-*` backups;
interrupted staging files use the same prefix. They are never automatically removed, including
when a conversation recovery is discarded. Keep these backups until you have verified the
result; removing them can make an unfinished restore impossible to retry. Resuming a chat
never continues a partial file restore.

Rewind refuses missing media, an ambiguous or unsupported native cut, oversized recovery, or
inputs still being steered. Another person's or plugin's waiting input must first be sent or
withdrawn by its owner. Update an older engine if the preview never answers. See the
[rewind limits](./known-limitations.md#vendors) for the current bounds.

### Subagents

When the agent hands part of the work to a **subagent** (Claude's Agent tool, Codex's spawned
agents), the chat shows the call that started it, not the subagent's own commands and replies:
those belong to the subagent, and KAX keeps them apart so they never read as the main agent's.
KAX tracks each subagent's status, token count, tool calls and running time as it works.

**Stop** stops the whole session, subagents included, background ones too. KAX can also stop
one subagent on its own, move a foreground Claude subagent to the background, or send direct input
to an open subagent whose provider supports it, for anyone who may write to the parent session.
Observers cannot do any of these.

**Subagent progress summaries** (machine settings, **Providers**, Claude) add a short live line
about what each running Claude subagent is doing. They are **off by default**, because each
summary is a small extra model call per running subagent, about every 30 seconds. Only the
machine's owner can turn them on, and the change applies to sessions started afterwards.

### Two kinds of session

| | |
| --- | --- |
| **KAX-started** | KAX launched the agent, so it can send messages to it and answer its permission prompts. You can have several at once. |
| **Mirrored** | You started the agent yourself, in a terminal or in the vendor's own desktop app, and KAX is reading its transcript. **Read-only** until you take it over. |

Mirroring is controlled by **Mirror sessions started outside KAX**, under **Settings → This
machine → Engine**. It is on by default, and it applies from the next engine start. KAX reads:

- Claude Code transcripts under `~/.claude/projects`;
- Codex CLI and Codex Desktop transcripts under `~/.codex/sessions`;
- Claude Desktop transcripts, which land in the same place as Claude Code's.

A mirrored conversation shows as **running** for as long as a live Claude or Codex process holds it,
however quiet it is, and as **ended** only once nothing holds it and it has been quiet for five
minutes; see
[known limitations](./known-limitations.md#conversations-started-outside-kax-when-they-show-as-running).

#### Sessions started by scripts and agents

A machine that runs `claude -p`, Agent SDK jobs or `codex exec` (an agent reviewing code, a CI
script) writes a transcript for every run, and KAX would mirror each one. So those are **hidden by
default**: KAX reads which program started each conversation from the transcript itself, and
leaves the non-interactive ones out of the session list, search results and the **Import projects**
list. Open **Switch machine → Workspace settings → Chat list** and turn on
**Show sessions started by scripts and agents** to see
them. Sessions KAX started, sessions you take over, and sessions KAX cannot classify remain
listed. Hiding automated sessions does not close their open tabs.

Hovering a session in the list shows what started it (for example *Started from: Codex CLI (exec)*
or *Started in KAX by Ann*), when it began, and when it was last active. A branch names the
original chat when available. Unrecognized programs appear as *another program* with any
detail supplied by the daemon. The dates and elapsed times follow the app language. The last-active time
updates as a mirrored conversation continues, even when its transcript is not open. Opening a
mirror does not count reading old records as new activity. Move into the panel to select and copy
its title, folder path, or other details. With keyboard focus on the session row,
press Right Arrow to focus its open panel; Escape closes it and returns focus to the row. Hovering a project
heading shows its card: the session count, the folder paths, and the buttons to pin the project and
to edit it. Moving straight along the list switches to the next title's details as the pointer
arrives. Moving toward an open card keeps it available while you cross into it.

Clicking a project's name folds its chats away, and clicking it again brings them back. A folded
project shows how many chats it is holding, and stays folded after the app restarts. Every button
on the card — pin, edit, and reconnect or sign in when a checkout cannot be reached — is also on the
project's **⋯** menu, which is the way to reach them from the keyboard.

A mirrored session appears in the list with a line over a disabled composer:
*"Another program outside KAX is running this conversation (…) — click to take over."*

### Taking over a mirrored session

The locked composer keeps the reported provider, model, reasoning effort and approval mode visible
in its toolbar. Model, effort and approval controls are visibly disabled while another
program owns the conversation. Provider switching is also unavailable for mirrors, including
resting mirrors that KAX has not taken over. The
model comes from the vendor's transcript. Claude's native approval mode and Codex's approval policy
are shown when recorded, including while the relay is unreachable.
An unfamiliar native mode is labeled unknown rather than mapped to a different approval policy. The
notice shows the process name followed by its executable version when available, then its process ID.
The locked chatbox keeps its blurred appearance, with the notice and read-only settings readable above it.

Click that line to take over. KAX asks you to confirm, because **taking over ends the program
that is running the conversation**, such as your own `claude` in a terminal. It asks that program to
finish what it is writing and exit, then continues the conversation as a session KAX owns. From
then on you can type into it and approve its tool calls from anywhere. While KAX waits for the
program to stop, the locked composer shows a spinner, and the session will not start a second stop
until the first one has finished, from this window or any other.

If the program cannot be asked, or will not exit, KAX leaves it running and the line changes to
*"… did not stop when asked - click to force stop it."* On Windows this is what always happens,
because Windows offers no way to ask a program to exit gracefully. Clicking it asks you again, and
warns you first: **force stopping ends the program immediately**, without letting it finish, so a
reply, tool call or file it was in the middle of is cut off and the conversation's last entry may be
lost. Confirm, and KAX ends the program and continues the conversation here.

When KAX cannot tell which program holds the conversation, it will not stop anything, not even by
force: close the conversation there first, then take over. The same applies when one program is
running other conversations as well, such as the Codex desktop app.

Observers cannot take over. If your role on the machine is observer, the app says so, and an owner
can make you a collaborator.

### The Summary card

Each chat has a **Summary** card at the top right, under the chat's header. Its **Core** group
contains Tasks, Subagents, and Outputs. The core plugin set comprises Core, Git, GitHub, Claude,
Codex and Gemini: all six are always bundled with the desktop app, installed app-wide and enabled
by default. They can be disabled; their bundled packages cannot be uninstalled. Existing app installations
receive any missing core plugins once on upgrade. A later Disable choice is preserved across
restarts. The optional studio plugins start off.
**Tasks** shows the agent's plan, with the current task highlighted and finished tasks struck through.
**Subagents** shows the children the chat started, their status and duration, and opens their chats
when selected. **Outputs** lists files the chat produced. For mirrored Codex chats KAX uses the
title saved by Codex when available. When the chat's folder is a Git repository and the **Git** plugin is on (it comes
with KAX and is on by default; turn it off in the Store and the card has no git), the card has a
**Git** section. It uses the same controls and theme as the rest
of the card: a collapsible Git header, a branch summary, and aligned, collapsible headings for
commits, changes and pull requests. Hover a section heading or focus its toggle to reveal the
chevron. Hovering a relevant Git heading also reveals a `?` with a tooltip explaining any
limits on the history that was searched. Use the chat header's Summary button to open or
close the card.
In the task panel and the chat list, overflow rows show three dots until hovered or focused.
Both lists animate their folds, respecting reduced-motion settings.
Uncommitted changes show one row per file in the chat's checkout. Commits attributed
to the chat can come from another branch or linked worktree in the same repository. Click a commit
or changed file to open its diff in Review; the refresh button beside
the header updates the data. These work the same in Claude and Codex chats.
When you reopen the Summary card for a local chat, recent Git results can appear immediately
while new results load. The row actions become available once the new data arrives.

- **The branch** the chat is working on, marked when it is a worktree, with how far ahead of or
  behind its upstream it is, and how many files have uncommitted changes.
- **Pull requests** (or **Merge requests** for a GitLab remote) - added by the **GitHub** and
  **GitLab** plugins, which extend Git. Both ship with KAX; GitHub is turned on wherever Git
  already was. Turning a forge plugin off stops it asking the forge -- rows that were only open on
  the branch disappear -- while pull requests this chat itself opened stay listed from the chat's
  own record, and the rest of the Git section is unaffected. A self-hosted GitHub Enterprise or GitLab host is added under the plugin's
  **Additional hosts** setting. The forge is asked with this machine owner's `gh`/`glab` sign-in,
  so only the owner sees these rows unless the owner sets **Who can read review data** to
  *Anyone this machine is shared with*. Each row says where it came from: open on this branch
  (from `gh` or `glab`), opened by this chat (from the chat's own record), or both. Without a signed-in `gh` the
  section says the open ones could not be checked rather than claiming there are none. Clicking a
  pull request opens its page in your browser. A request counts as opened by this chat when the
  chat's record has Claude's PR link, or a successful `gh pr create` / `glab mr create` whose output
  names it (Codex chats included). A URL merely mentioned in a message is not counted.
- **Commits by this chat** - the commits this chat made, newest first. "Made by this chat" is read
  off the chat's own record: a command the agent ran that wrote a commit (`git commit`,
  `cherry-pick`, `revert`) and printed it. A commit made by hand in another terminal, by your editor,
  or by a `git merge` is not counted - those are in the branch's history, folded underneath. On an
  older engine that cannot read the chat's record, the section is titled **Commits** and lists the
  branch's history.

To see a diff, use the **Review** tab in the right-hand panel.

Background commands, the files and images the agent wrote, and the MCP servers in use round it out.
Click a subagent, a command or a file to open it in the right-hand panel; click a server to open
the MCP servers panel.

**The goals come from the whole chat, not just what is on screen.** When you open a chat, KAX
reads its older history in the background, so a plan the agent set long before the last few hundred
lines still shows up without you scrolling to the top. While that reading runs, the card's toggle in
the chat header carries a small pulsing dot, and the **Core** section says *"Reading this session's
history for its plan…"* in place of its goals. A very long chat is read only up to a memory budget
(see [known limitations](./known-limitations.md#plugins)); its Core section then says an older plan
may exist rather than that there is none.

**The card is there from the first message.** Goals, Subagents and Outputs are always present, with
a quiet line each - "No plan yet", "No subagents", "No files written yet" - in a chat where nothing
has happened yet, so the card is in the same place at every point in the conversation. Background
commands and Sources appear only when the session has them, and so does git: a folder that is not a
repository has no branch or history to show, and the card says nothing about it.

The card keeps the conversation at its reading width. From 1144px of chat-panel width, the
conversation and task panel (the **Summary card**) fit beside each other as a centered group.
From 1448px, the conversation centers on the chat pane itself, with the card in its right margin
and blank space on the left. Closing the card preserves the conversation's position.

With less space, or with multiple chats visible, the list icon in the header opens the card as a
popover. **Esc**, the icon or a click elsewhere closes it. The app remembers your choice for
pinned and popover layouts on this computer.

The files/reviews panel is the **reference group** in the Buddy layout design, also called the
**file previewer**. From 1200px of editor-area width (the area to the right of the sidebar), it
sits beside the chat. Below that it stacks above the chat at full width; closing its last tab
gives the chat the whole height back.

### Sessions that have exited

Hover a session row to see its provider, recorded model and endpoint (when available), machine,
folder and timing. Endpoints are shown without URL credentials.
Hover over the provider icon for its name. If **Archive** or **Rename** is unavailable,
focus or hover over the action in the session menu to see why.

When the agent process behind a session exits, the session stays in the list with its transcript
and normal composer.
Sending a message starts the agent again on the same conversation, and it carries on from where it
left off.
You can choose a model in an exited Claude or Codex session before sending. The choice is saved
without starting the agent, and the next message resumes the conversation with that model.

### Changing the model while the agent is replying

In a Claude chat you can open the model menu while a reply is still running. The reply in progress
keeps the model it started with. The model you pick is used from the next turn, and **Takes effect
next turn** appears beside the menu until then. Messages you queue during the reply also go out on
the new model. Every window open on the chat shows the same hint. To cancel, pick the running model
again before the reply ends.

The provider menu (Claude or Codex) still works only when the chat is idle. A running Codex chat
cannot change model at all, because Codex would have to restart the agent to do it.

### Steering the agent while it works

In a Claude or Codex chat, a message you send while the agent is working **steers** the turn in
progress instead of waiting for it to end. The agent reads it at its next tool call and adjusts,
and the turn is not interrupted. Until the agent has read it, the message stays above the composer
marked **Steering** (引导中) with a **Send after this turn** (等这一轮结束再发) button that takes it
back and sends it once the turn ends instead. Once read, it appears in the conversation where the
agent received it, labelled **Steer** (引导), and stays visible when the round is folded.

A message that is waiting for the turn to end offers **Steer now** (立即引导) to hand it to the
running turn straight away. Pressing Stop takes back any steer the agent has not read yet; it waits
in the queue like any other message.

Steering needs a Claude CLI that reports the `interrupt_receipt_v1` capability (Claude Code 2.1.280
does) or Codex's app-server. Chats on an older Claude, on Gemini, in a terminal, or on an engine
that predates this feature keep the old behaviour: messages sent mid-turn wait for the turn to end,
and the steer buttons do not appear. If the turn ends just as a steer is sent, the message waits and
is sent as the next turn.

### Which models a menu offers

The model menus list what each agent's own CLI reports, read when KAX starts and whenever you
press **Refresh** on a machine's **Models** list, plus what your provider endpoint lists and any
model ids you add. KAX keeps no list of its own, so a new model appears as soon as the installed
CLI offers it. **Default** is always offered: it starts the agent with whatever model it is
configured for.

A CLI alias is shown with the model the CLI says it runs, such as `opus[1m] → claude-opus-5-5[1m]`.
On a machine's **Models** list, an endpoint listing that model does not add a second row. Each model
is tagged **CLI**, **Upstream** (your endpoint) or **User**, and the **Show** filter hides a model
only when none of its sources is shown.

A proxy that serves many vendors' models, such as one that routes Claude, GPT, Gemini and DeepSeek
on one endpoint, lists all of them for every agent, because a proxy that translates between vendors
can run any of them. The menu puts each agent's own models first, then other vendors' models under
headings such as **OpenAI models** and **Gemini models**, then **Other models** for ids KAX does not
recognise. On the machine's **Models** list, a row naming another vendor's model carries a badge
such as **OpenAI** or **Other**. KAX reads the vendor from the id alone (`claude-…`, `sonnet`,
`opus` and `haiku` are Claude; `gpt-…`, `o3` and `codex-…` are OpenAI; `gemini-…` is Gemini).

To stop offering a model your endpoint lists, press **Hide** on its row in the machine's **Models**
list. That hides it from that agent's menus for that machine, on this computer only. It stays
hidden when you refresh the list, and the **Hidden** list under the models has a **Restore** button
for each one. A model a chat is already using stays in that chat's menu.
In an existing chat, the model menu shows the provider's own models and
custom IDs with no recognized family. A new draft can also list other
model families served by the same gateway.

When a model offers both standard and 1M context, choose its name for standard
context or its **1M** chip for the longer window. With the row focused, press
**Left** for standard or **Right** for 1M. Moving the pointer over the row
returns keyboard focus to it. A model available only in 1M has a fixed **1M** label.
Hover over the switch to see which model it changes. The selected switch
is filled, and the model ID tooltip shows the exact ID sent to the machine.

### Reasoning effort

The model button in a chat's message box shows the model followed by its effort in muted text,
for example **gpt-6.1-sol High**. Click it to open a shared popup for model and effort. Models
always open the effort panel first; click its combined provider and model button to open the
model list, or use the list's back arrow to return. Access mode sits at the left of the composer and
model selection at the right. The provider icon and model name form one button in the popup.
Its narrow left rail shows provider icons. Hover or keyboard focus widens only that provider's
cell to reveal its name. The model list scrolls independently, keeping the provider icons fixed.
The list shortens when you resize the window so you can still reach the back arrow and
provider settings.
In NSH, saved connections appear below the current provider. Hover or focus
a connection for its name. Choosing it switches the existing chat in place.
Selecting another provider browses that provider's models. Picking a model opens the confirmation
to create a live fork draft; the real fork is deferred until its first prompt.
In a new NSH draft, picking a model sets both the provider and model for that
draft. Press Escape before picking to keep your previous selection. **Configure
providers…** opens the selected machine’s provider settings.
Providers marked **Testing…** are unavailable until their check finishes. If a
check fails, the draft shows the provider’s reason so you can change the
configuration or choose another provider.
The list shows the current provider's models and
keeps the current session model selected, including custom or proxied models. Models without
effort levels keep the effort panel visible without a dial.
If the agent needs to finish its turn before switching models, the model list
explains the wait. You can still adjust effort for your next message.
Effort sets how much the agent thinks before answering, for Claude and Codex:
the selected level appears above a dial with one stop per reported level. Click or drag the dial,
or use the arrow keys, Home and End, to choose a level. The dial's light and animation grow with
effort; reduced-motion settings turn the animation off. The reset arrow returns to **Default**.
At **Ultra**, a light moves around the edge of the effort panel. With reduced motion,
the border stays still.
Clicking the dial at the model's default level explicitly selects that level.
If you switch to another model from the same provider, that choice carries
over when supported.
The level travels with your next message:
a message you type while the agent is busy waits, and so does its level. It then stays until you
change it.

**Default** hands the level back to the agent. For Claude that means your Claude settings. A Codex
conversation cannot drop a level once one was set, so there **Default** sets the model's own default
level, which the panel names.

The level you pick in a chat also becomes what that provider's next new chat starts at. KAX
remembers it on this computer.

### Reply language and long conversations

**Settings > Appearance > Agent reply language** pins the language agents answer in. It is
**Not set** out of the box; choose a language, or **Same as the app** to follow KAX's own
language. Once set, every message you send carries a one-line reminder of it, in Claude and Codex
chats alike, so a long conversation does not drift into another language part-way through — a
rule given once at the start, even in a project's `CLAUDE.md`, can stop being followed in a very
long chat. The reminder is not shown in your message bubble, and the setting is yours: in a shared
chat each person's messages carry their own choice. A project that wants one language for everyone
can still say so in its `CLAUDE.md` or `AGENTS.md`.

When a conversation fills more than 60% of the model's context window, a note above the message
box says so and offers **New chat**, which opens a new chat in the same folder on the same machine.
**Dismiss** hides it until the conversation grows by another tenth of the window. Claude and Codex
chats that KAX runs report how full their context is after each turn; a chat that has not
finished a turn since KAX started it, and a read-only mirror of a session started elsewhere,
show no note.

The same reading is shown on the model line under the message box, as a ring and a figure such as
**42% · 84K / 200K**: the share of the window used, then tokens used and the window's size. Hover it,
or move focus to it with Tab, for the exact counts. It turns amber at 60% and red at 90%. It
disappears after you switch model or the conversation is compacted, until the next turn reports
again.

The gauge button beside that reading opens **Context and provider limits**. **Compact now**
summarizes the running agent's context while keeping KAX's transcript. It is available only
at rest and when the running adapter supports it: Codex uses its thread compaction RPC; Claude
must advertise its native compact command. Typing `/compact` in the composer uses the same
control. A request acknowledgement is not a completed compaction; the agent reports the outcome
in the transcript. Unsupported agents and read-only sessions cannot be compacted here.

**Refresh limits** asks this session's provider for its subscription windows, including 5-hour
and weekly limits when reported. These are provider measurements, separate from context tokens
and estimated API costs. Missing usage or reset times are labelled unknown. A reading older than
one minute, past a reported reset, or retained after a failed refresh is labelled stale; KAX
never assumes a reset restored the quota. Some API/proxy sign-ins report no plan limits. No
account is changed or switched by refreshing.

### Archiving a session

**Archive** (on a chat's row when you hover it, and in its **⋯** menu) takes a finished chat out of
the sidebar without deleting anything. You can archive a chat only when nothing is running it, and
only if you can write to it. Archiving is shared: everyone who can see the machine sees the chat
leave the list.

The sidebar then shows **N archived** under the list. Click it to open the **Archived** page for the
machine you have selected. In NSH, the page and count follow the sidebar's machine even
when the open chat belongs to another machine. The page lists the archived chats as ordinary
one-line rows, newest first:

- **Click a row** to open the chat and read it. Opening it does not unarchive it.
- **Unarchive** (on the row when you hover it, or in its **⋯** menu) puts it back in the sidebar.
- **Send a message** in an archived chat and it is unarchived for you. It goes back to the sidebar
  when the machine accepts the message. A message the machine refuses (for example, one from an
  observer) leaves the chat archived.

### What a session is attached to

A session belongs to one **machine** and runs in one **folder** on it. One machine may have many
folders, and a workspace **project** can have a folder on several machines. When you file a folder
under a workspace project, its path on that machine is registered on the relay, so that other
people in the project can see where it lives (see [§6](#6-what-the-relay-can-see)).

The workspace sidebar groups conversations on the selected machine by project.
Switching machines updates the chat rows, counts and bulk archive preview. Project
settings still list folders on every machine. With a relay that reports workspace
assignments, NSH offers only machines in the project’s workspace when adding
a folder. A direct machine share alone does not grant workspace membership.
When the client receives a workspace
update that moves a folder between machines, it refreshes the session list
even if the folder path is the same on both machines.
Choose **Projects › ⋯ › Open projects list** in the session sidebar to see and edit all projects
in the active workspace, including projects with no folders. Use **Hide projects with no local folder**
to hide projects that have no folder on this machine. The filter applies when this machine is
linked to the workspace. The full Projects page and pinned chats are unaffected.

Pinned chats appear at the top of their project or folder and in the pinned section.
The pinned section always shows the most recently active chat first. Within a group,
pinned chats follow your selected sort order.

Hover over a project heading or its actions to see its details. Move into the card
to pin or edit the project. An **offline** or **sign in** mark on the heading means a
checkout needs attention. Use **Reconnect** or **Sign in** in the card for that machine.
The card counts all chats, while a folded heading counts the ones it would reveal.
Press **Esc** to dismiss a project or chat card. The **New chat** icon beside
the actions menu opens a draft in this computer's first linked folder for the project,
even while you browse another machine. Without a local machine binding, the shortcut uses
the selected machine. Projects without a folder on the target machine show
**No local folder** and a shortcut to **Folders** in project settings instead.
The editor starts on this computer's linked machine. If it's offline, choose another
online machine explicitly to manage its folders. Changing a project folder updates
the session list automatically.
To add a project, press **+** beside the **Projects** heading. The **New project**
panel opens in the editor area, where a new chat opens, rather than in a dialog. Press **Escape** or
**<** to close it.

A project can have **several folders**. Type a path and press **Enter** or **Add to list**. You can
also use **Browse…**, or click a folder that sessions have run in. Each folder goes into a list, and
**×** removes one from the list. Nothing is created until you press **Create**. If a path is still
in the field when you press **Create**, it is added too.

On desktop, browsing for a file or folder on this computer opens the system picker (File Explorer
on Windows or Finder on macOS) at the system's default location. Browsing another machine, or
using Kax from a browser, still uses Kax's in-app picker. Picking a path does not bypass the
daemon's access checks.

- In the **local workspace**, a project's folders are all on one machine. The first folder in the
  list names the project by default, and the others are filed under it. In NSH, if the first
  folder already belongs to a project, leave the name blank to add the other folders to that
  project. A standalone folder joins directly. Moving a folder out of a multi-folder project
  asks for confirmation, whether you start from a new project, project settings or a chat
  draft. Declining stops the batch and keeps the folders already added.
- In a **shared workspace**, a project needs a name. Folders are optional and can be on different
  machines: choose the machine before you add each one. Each folder becomes a checkout of the
  project. The **Projects** section lists only projects created in that workspace. Registering a
  folder locally does not make it a shared project or list its chats under a project there.
  When a folder moves, NSH lists its chats under the most specific shared folder on that
  machine. A nested folder assigned to another workspace stays out of this list.

In the **NSH client**, open **Servers** near the bottom of the rail to switch
between saved accounts or open the current server’s web dashboard. When two
accounts have the same name on the same server, the menu also shows their user IDs.
If a shared workspace shows **Sign in to continue**, choose **Sign in** to check
its saved server address. You can correct the address or switch back to Local.

The NSH sign-in, phone approval and recovery dialogs follow the app language.
On a server with password sign-in, focus **Sign in** or **Create account**
and use Left or Right to switch between them.

To add a server, choose **Join a server...**. NSH checks the official or saved
server automatically. If the check fails, press Enter to try again. Choose
**Use a custom relay** to enter a different address or paste a server invite.
The sign-in options depend on the server. For password
sign-in, check the server name, enter your email and password, and choose **Sign in**.
For an AlayaLab account, continue in the browser and check that the code matches
the one shown in NSH before approving. If your browser didn’t open, choose
**Open browser**. Choose **Start again** to cancel the current request.
To use **Sign in with your phone**, scan the QR code in the signed-in KAX phone
app or enter the sign-in code. Compare the six digits on both devices before
approving. If the request expires or is denied, choose **Get a new code** to retry.
You can also approve from another signed-in desktop. On that desktop, open
**Settings → Account → Approve a sign-in** for the same server. Paste the
verification link or type the sign-in code, then choose **Review request**.
Check the device details and compare the verification digits if shown.
Choose **Approve sign-in** or **Deny**. Sharing your account key is a separate
step described below.
If the server supports email sign-in, choose **Create account**, enter your email
and display name, and confirm a password of at least eight characters. Wait for
the verification check if shown. If asked, confirm your email using the link the
server sends, then return to **Sign in**. Otherwise NSH signs you in automatically.
On first sign-in, NSH sets up recovery. If your account key could not be backed
up using a password, save the recovery code shown and choose **I saved it**.
If you close the dialog first, sign in again on this device to see the code.
NSH keeps an encrypted copy on this device until you acknowledge it.
When you sign in on another machine, NSH tries to unlock the account key with
your password. If it needs approval, compare the six digits with the ones on
an already signed-in machine. On that machine, open **Settings → Account** and
find **Machines waiting to be added** under the same server account. Choose
**Approve** only if the digits match. If the machine appeared after you opened
Settings, reopen Account to refresh the list. You can also enter your recovery
code or paste an exported recovery key. **Continue without recovery** leaves
the device without the account key and may prevent access to session data.
In **Settings → Account → Local workspace**, edit **Display name** and choose
**Save name** to update your local presence. This keeps your server profiles separate.
Under a signed-in server, choose **Upload a picture**, **Replace** or **Remove**.
NSH crops the center of your PNG, JPEG or WebP to a square and uploads a
128 × 128 PNG. People who share sessions with you can see the picture.

Under **Settings → Account**, **Download my data** saves the server’s JSON
export. **Export recovery key** saves a separate file that can unlock the
account. Keep it in a password manager and remove the original file. Changing
your recovery code does not revoke that key.

If you lost your recovery code, choose **Regenerate recovery code** on a
device that holds the account key. The new code replaces the old one. Choose
**Save to file** to keep a recovery kit, then **I saved it**. If you close
Settings first, reopen Account and choose **Show unsaved recovery code**.
Regeneration keeps the same account key, so it cannot revoke access for
someone who already used a leaked code. NSH requires a server with conditional
recovery updates. If another device changes the code or resets the account key
first, reopen Account to review the current state.

**Reset recovery identity** in NSH is a last resort when you have lost the key.
Check backups, guardians and other devices first. Confirming replaces the key, revokes
other devices, and requires you to enroll machines again. Existing encrypted archives become
permanently unreadable. Save the new code before leaving Account. If the response is
interrupted, reopen Account on the same device and check for an unsaved code.

NSH keeps each account’s cached chats and unsent drafts separate in memory until you close the app.
**Sign out** clears the selected account’s cached chats and drafts on this device.
It keeps your archive keys, machine connections and running sessions. If the server
cannot confirm revocation, the menu reports that local sign-out succeeded.
After connecting, select a workspace by its
initials on the left rail. Hover to see its full name. Each workspace appears once,
even if it spans several machines. Use the sidebar to choose a machine.
**Start** offers **Search all chats** and, if your role allows it,
**Create project**. You can also choose a workspace on **New project**.
Select an online machine, then type a path or use **Browse…**
to choose a folder on that machine. To add a checkout later, open **Projects → Edit → Folders**.
If NSH cannot confirm access, choose **Check again**. Adding a folder requires
write access to its machine. If a machine disconnects during creation, the
failed folder shows the reason. Reconnect or remove that row, then choose
**Create** again. NSH skips folders already marked as added.
If the machine registers a repository root instead of the subfolder you entered,
NSH shows both paths. Choose **Done** to continue without submitting the folder again.
Press **Enter** in the name field to create the project. Each machine has its
own folder input. Press **Enter** there or **Add to list** to stage a typed
path before switching machines. If no machine was connected when you
started, choose one explicitly when it comes online. **Browse…** stages the selected folder
immediately and clears the typed path. If you change destinations while the picker is open, pick again
for the new destination. For local projects, select a suggested folder again
to remove it from the list before creating the project.
Under **General**, managers can rename or delete a shared project and owners can transfer it.
Under **Permissions**, choose a project role or restore the inherited workspace role.
In **Folders**, select the machine first. **Take out of the project** removes the shared
checkout and keeps the folder registered on the machine. **Remove folder** also unregisters
it there. For older checkouts that have no recorded registration ID, **Remove folder**
requires a single matching registration on that machine. If another visible checkout
uses the same folder, choose **Take out of the project** instead.
Adding a folder that belongs to another project in this workspace asks you to
confirm the move. The files stay in place.
For local projects, **Name** is optional and changes only the display name; **Browse…** opens
the system folder picker.

Open **Projects** to see location and chat counts. Selecting a project opens **General**.
If a teammate renames a project, the name updates here unless you have started editing it.
In narrow windows, use the menu at the top of project, machine or app settings to switch sections.
Workspace viewers can inspect projects but cannot add one. **Import projects** on
the local Home page lists folders on this machine; shared workspaces do not show that list.

Hover a chat title or project name to preview its details. You can move
diagonally across other rows to reach the card. Pause on a chat button to
see its own tooltip instead. Clicking the title hides the card for one
second. Leave and return to see it immediately. Click a project name to
fold or expand its chats. NSH remembers which projects you folded.
Changing the app language updates sidebar menus, preview labels and
the number of remaining chats. Project names and chat titles stay as entered.

In NSH, open the **…** menu beside **Projects** and choose **Mark old chats done…**.
Choose **7 days** or **30 days** and review the list before confirming. Running,
renamed and open chats are excluded. **Undo** restores chats confirmed by their
machines. Switching workspaces or machines clears this undo action.
**Hide projects with no local folder** hides shared projects without a checkout
on this computer when its workspace binding can be identified.

In a chat row’s **…** menu, choose **Rename**. Press Enter to save or Escape
to cancel. In the project’s **…** menu, select a machine to open its permissions.
If a checkout is unreachable or requires credentials, the project card and menu
offer **Reconnect** or **Sign in** for that checkout.

In NSH, **New chat** lets you choose the project, then a registered folder on the selected
machine. Clearing the folder keeps the project selected. Up to four shortcuts below the
composer show other recently used folders on this machine.
Choose **Add project** from the project menu to create one and return to the draft.
**Add folder…** in the folder menu registers a folder and selects it for the chat.
Both actions keep the prompt you typed.

In a fresh NSH draft, open **Model**, pick a provider and select one of its
models to enable Send. Browsing a provider and closing the menu leaves the draft
unchanged. Open the selected model again to adjust effort or switch models.
Use Up and Down or type a model name, including version dots and hyphens,
to highlight a model. Press Enter
to select it. In a new chat, Tab moves from the model list to **Configure
providers** and Shift+Tab returns to the highlighted model.

The model menu groups models by family when a provider offers more
than one family. Hover over an ID beside a model name to see the exact value
the chat sends and, when available, the model the provider resolved it to.
If the active profile has a saved model list, the tooltip also says whether
the endpoint listed the ID. Opening the menu doesn't run a test prompt.
Under **Machine settings → Providers & Models**, select a provider. The **Show**
filters apply to that provider across machines on this device. Use **Hide** on
an upstream-only model to hide it for just this machine, or **Restore** under
**Hidden** to bring it back. Your current selection stays available in the menu.

Under **Authentication**, choose the command-line login, credentials from
the provider’s settings file, or **Base URL + API key**. **Add a profile**
saves a connection on the selected machine. Select it and choose the profile
mode to use it. **Ask the endpoint** sends a request from that machine using
the stored key and replaces only that profile’s list of model IDs. **Test**
sends a real message to the selected provider and may cost money. Claude’s
optional **Subagent progress summaries** also use extra calls and apply to
new sessions.

In NSH the new chat header names the machine. Its close button discards that
draft and its attachments. If the machine refuses to start a chat, the sidebar
keeps the reason visible until you dismiss it or try starting another chat.

In NSH, select **+** on the left rail. With a tab focused, use Left or Right
to switch between **Create** and **Join**. On **Create**, name the workspace and
choose **Trusted relay** or **Private** with the arrow keys. On **Join**, paste an invite code or
link for the connected server, accept or decline an invitation, or request
access to a public workspace. You can also paste a machine auth key here to
enroll this computer. A trusted workspace requires your consent before
enrollment. Editing the key clears that consent.

You can also open the workspace switcher above **New chat** and select **New
workspace…** to create one on the connected relay. Enter the name and press
Enter or **Create**. To invite someone to the selected shared workspace,
choose **Invite people…** from the same menu.

If a relay disconnects while you’re in a shared workspace, NSH keeps the last
workspace visible and shows when it last fetched the machine list. In **Machines**,
hover over **cached** to see the age of the list. A hollow dot means reachability
is unknown. The **no access** badge appears only for an explicit refusal. Choose
**Retry** to reconnect the same account. Local views stay available.

When a machine offers an agent terminal, select **Terminal** in the NSH session
pane. Entering terminal mode restarts the agent in the same conversation. A
busy agent may refuse the switch. **Chat** returns to the transcript, which
updates as whole messages and tools finish. The separate workspace shell
remains available in the reference column.

For a session with a worktree that reports file status, switch between **Chat**
and **Diff** in the same NSH pane. Diff lists changed paths and their status.
Until the machine reports file status, the pane says it is unknown. If the
worktree goes away, **Chat** takes you back to the transcript.

In NSH, **Settings → Experiments → Turn lock** shows who holds the keyboard
in a shared running session and how long the turn has left. Select **Release** to
hand it back. Taking it from a collaborator requires confirmation. The control
is off by default.

In NSH, the machine owner can open **Machine settings → Prompt enhancement**
to choose a provider, model and optional instructions. Rewrites use that machine’s
provider credentials and credits. Press **Ctrl+Shift+E** (**Cmd+Shift+E** on Mac)
to rewrite a draft. Review it or restore the original before sending.

For a one-message plan review, select the lightbulb before sending. On a machine
configured for Claude plan review, Send generates a plan from the written request.
While the plan is being prepared or reviewed, the prompt and attachments stay fixed.
In a new chat, cancel the review before changing the project, folder, approval mode,
provider, model or effort.
Choose **Make changes** to request a revision or **Approve and start** to send the
task and approved plan to the working agent.

In NSH, open the model button in a draft or chat to adjust **Reasoning effort** for
the next message. Drag the dial or use the arrow keys while it has focus.
Press Shift+Tab to reach the model name and Enter to browse providers and
models. **Reset to default** uses
the model's reported default, or the agent's setting if none is reported. A chat
keeps its choice. A draft keeps its own choice on that machine until the chat
starts, when it becomes the preference for new chats with that provider.
If a model doesn't support a saved level, the picker warns you and the message
uses the model's default instead.

Choose the model name inside the picker to change models. Type the beginning
of a model name to find it. When the provider offers both context sizes, choose
**1M** or press Right for the larger window and Left for standard context.
Models offered only at 1M have a fixed badge.

Choose a folder before attaching files. NSH holds the files in memory until you send,
then uploads them to `.kax/attachments` in the chat's working folder on the selected
machine. Each file can be up to 32 MB. If a write fails, your message stays in the
composer. Files already written may remain in that folder.

If another program is running the conversation, close it there and choose **Retry**.
**Take over** asks you to confirm before requesting that the program stop. If that
fails, **Force stop** may be offered for the same process. It can interrupt a write
and lose the last reply, so it requires a separate confirmation.

To continue independently, choose **Fork** on an occupied chat or **Branch from here**
in the chat menu. Branching from a reply keeps that turn; branching from a prompt
opens it for editing before sending. Choose the destination machine, provider, model
and folder. On another machine the new chat receives a transcript, which may be
shortened to fit. Branching leaves the original chat running.

The new chat’s header links back to the original when it’s available. A warning
appears if older messages were shortened. If the original was suspended by a
provider switch or rewind, click the suspension notice and confirm **Resume chat**
to continue there. Resuming does not send a message or change the other chat.

Unsent messages and staged files stay with their chat while the app is open.
Choose a workspace in the rail, then use the machine switcher to select where
**New chat** opens. You can draft for an offline machine. If the workspace has
no machines, **New chat** is unavailable until a machine appears.

New-chat drafts are separate for each workspace and machine. A project's **New chat**
shortcut brings an existing draft on that machine to the front. It keeps your
current folder and attachments. To move the draft, use its folder picker.
In NSH, choosing or
explicitly clearing the folder saves the draft locally, including its provider,
model and approval mode. Leaving the suggested folder untouched does not save
the draft. NSH restores up to 131,072 characters of each saved prompt. You can
still send the full text before closing. Reattach files after a restart.

If the relay disconnects,
remote conversations become read-only. If starting a chat times out, check the machine's
chat list before retrying: it may have created the chat without receiving the first message.
If the daemon refuses a message, NSH shows the reason and the original prompt. Choose
**Send again** after resolving the problem, or **Dismiss**. Retrying leaves newer text
in the composer untouched.

In NSH, tool requests appear above the composer. **Allow** applies once and becomes
available after a short delay; **Deny** works immediately. Agent questions appear
above tool requests. Select answers, add notes where offered, or choose **Skip**.
If several questions are open, the newest appears first. You can type a normal
message again once all questions have been answered, skipped or withdrawn.

In NSH, sent images appear beside your message. Images from completed tools
appear together below the reply, even when the work is folded. You can also
expand an image-producing tool call to see its thumbnails. Select an
image to enlarge it, use Left and Right to step through the images, and press
Escape to close the viewer. **Save image** opens a local save dialog.
Hover or focus an image backed by a file to copy its path. In local mode,
**Show in folder** and **Open with default app** use the chat machine’s desktop.
If opening the file would run it, you can cancel or show it in its folder instead.

In NSH, expand a file in an edit step to see the proposed lines. Pending and
refused changes are labeled. Once the tool confirms an edit, its collapsed row
shows the number of lines added and removed. **Open diff** opens that tool call
in Review, with the selected file first. Review follows the result if it arrives
while the panel is open.

The badge beside the chat title shows **Chat** or **Terminal + chat**.
Select it to see what that interface supports and, when applicable, why
Terminal is unavailable on this machine. Choose the model and approval
mode in the composer. For a running Codex or Gemini session, switching models
requires **Restart and switch**. Wait for the current turn to finish first.
In an NSH chat, the `/` command and `@` people menus follow the input when you resize the window.
Use the arrow keys to highlight a command or person, Tab or Enter to choose, and Escape to
dismiss the menu without interrupting a running turn.

In **New chat**, type `/` to see commands for the current machine, folder and provider.
Sending `/model` with a model ID updates the draft without starting a chat. A timed
`/loop` starts after the new chat opens. Remove attachments first. Commands that
need an existing chat, such as `/diff`, stay in the draft with an explanation.

Where the agent offers `/model`, type it to open the picker or add a model ID
to request the same change. A resting session uses the selection on resume.

After a turn finishes, **View changes** opens its applied edits. Use the menu
in **Changes** to switch turns or see the **Whole session**. Hover a filename
on the turn summary for a preview, or select it to review that file first.
When a turn also edits files outside the workspace, expand **other files**
to see them, including temporary files.

When messages are waiting for the agent, NSH shows their authors and text above
the composer. **Discard mine** withdraws your messages. **Stop and send** interrupts
the current turn to send the queue. On agents that support steering, choose
**Steer now** to send your message during the turn or **Send after this turn**
to put it back in the queue. If disconnected, check the conversation before
resending a recovered message.

Click a viewer’s initials in the chat header to see their ID, session access,
relay verification and outstanding mentions. **+N** opens the remaining viewers.
Session owners can change another viewer’s role from **Access**.

In NSH, click a name above a message to see the sender’s ID when available.
Mirrored prompts without a sender use the machine owner’s name if known, or
**Unknown user**. Your own prompts say **You**. An extra line identifies turns
composed by a goal, loop, command or plugin.
Long prompts have **Show more** and **Show less** controls. Open **Command result
sent to agent** to read the original output, including any code fences, as plain text.

In NSH, type `@` and choose a person to address a message to them. The composer
shows who will receive it before you send. The transcript marks messages held
for a human reply. Click a mention to see the person’s profile or why the name
cannot be resolved on this relay. In NSH, author and mention profiles show live
access, verification and unanswered chats when available. You can also click a
name in **Workspace Members** or **Machine Permissions** to see a read-only
profile on the selected server, even without an open chat. To change a viewer’s
role, open their profile from the chat header. Each chat in the sidebar shows your unanswered
mentions. Counts above nine appear as **9+**; hover over the badge for the exact count.

Select the plug beside Attach to see the agent’s MCP servers. The badge counts
servers that failed or need sign-in. If there’s no plug, use **Show the MCP
servers** in the command palette to see whether the agent reported any servers.
**Refresh** checks the whole list. **Reconnect** requires a confirmed agent restart.

Open the gauge beside Send or type `/status` to check context and provider limits.
**Refresh limits** asks the provider for a reading. If it fails, the previous
reading stays visible with a stale warning. **Compact now** or `/compact`
asks an idle agent to summarize its context while keeping the transcript.
Check the transcript for the outcome after the request is acknowledged.

Expand **Background tasks** to see background shell commands and plugin jobs.
The list starts open. Completed jobs disappear at the next message. A plugin
job with no updates for ten minutes is marked **stuck**. Change this interval
or select **Never** in **Settings → Notifications**.

While the agent controls the screen, **Using this machine's screen** shows
the current action. The indicator clears when the call finishes or the turn
returns to idle.

In NSH, type `/` at the start of the composer to see the chat’s commands.
Use the arrow keys and Enter or Tab, or click a suggestion, to fill the draft.
While you compose text with an input method, the arrow keys stay with its candidate list.
For `/model`, type part of the model name to narrow the list. Press Escape to
dismiss suggestions. Screen readers can announce the number of matching
commands or people and the highlighted option while focus stays in the composer.
Commands unavailable in this chat show the reason.
In an existing chat, `/new` opens a draft with the same folder and provider.
`/init` asks the provider to write its project instructions, and `/1m on` or
`/1m off` switches between context sizes when the model offers both.
For a chat in a worktree, `/diff` opens its file status and `/review` requests
a review. In a shared workspace, `/share` opens **Workspace settings → Machines**.

In a chat that offers `/loop`, send `/loop 10m check the build` to repeat
that prompt every ten minutes. **Summary → Loop** shows the schedule, fire
count and prompt. Pause, resume or stop a Kax loop from the section header,
even when folded. Loops managed by another provider are read-only.

In **Summary**, expand **Core** for tasks, subagents and outputs. Select a
changed text file to see its edits in Review, or a server under **Sources**
to open the MCP panel. Lists show five items at first. Folded sections stay
folded when you reopen Summary.

**Subagents** shows running work first, including activity and token counts
when available. Expand the running and completed lists separately. Select an
agent once its child chat is available to inspect it beside the parent.

Select a command under **Summary → Background commands** to follow its
output in a read-only panel. Scroll up to pause following the latest text,
or scroll back to the bottom to resume. Use the chat link below the log to
return to the conversation.

On a completed shell step, **Open command in the right panel** shows the command,
full recorded output and exit code when available. NSH matches numbered results
to their commands even when they arrive out of order. When the results can't be
matched reliably, look on the first operation for the combined output.

If Claude is about to delete a resting conversation, **Keep a copy** saves
the transcript in the owning machine’s vault. The warning clears when that
machine reports the copy. Dismissing the warning hides it for the rest of
this app session without saving anything.

Hover a chat in the sidebar to check which program started it and when it
was last active. When the agent reports context usage, the composer shows the
percentage and token counts. At 60% it suggests a new chat. Dismissing the
suggestion hides it until usage increases by another ten percentage points.

While a background agent works, expand **Waiting for …** in the parent chat
to see each agent's status. **Open** inspects an available child transcript.
**Stop** targets just that agent when the provider supports it and you can
write to the running parent chat.

While the agent works, the current plan and activity appear at the end of the transcript.
Collapse the plan to see just the current step and completion count. In the NSH
composer, **Esc** closes an open command or mention menu first. With no menu open,
it interrupts the running turn.

If a folder cannot be added, the panel stops at that folder and shows why. The folders added before
it stay added. Press **Create** again to add the rest to the same project.

With **Auto register** on (the setup's Import sessions step, or the switch under Projects on this
machine's page), eligible folders where local sessions ran become individual projects. In the
native client this starts off; folders marked for review require manual selection. With it off, your **local
workspace** starts with no projects, and the **Projects** page says so. A conversation
KAX finds on disk (a mirrored session) does not create one: it is listed once its folder is in a
project. The sidebar does not show a project-specific empty message when there is no project on
the selected machine. If a local chat disappears from the engine's session list after reconnecting,
its tab shows **Close chat** instead of keeping the old composer open.
**New chat** brings the draft to the front, replacing the workspace page or another New chat tab.
Unsent drafts do not appear in the session list, even when started from a project.

In the draft, use **Choose project** to choose or add a project. **Choose folder** appears once
a project is selected and lets you choose or add a folder on the selected machine. Use the **×**
beside either selection to clear it for this draft. Clearing the project also clears the folder.
Kax defaults
the next new chat to the last project and folder it successfully started in for that workspace
and machine. Canceling a draft doesn't change that default. The model control uses the same
provider, model and effort picker as a running chat. Sending starts in the selected
folder without creating a Git branch or worktree.

In NSH, a new chat uses the selected folder's registration on the chosen machine.
Two machines can have the same path. In a shared workspace, the chat belongs to
that folder's checkout. If the checkout changes while files are uploading, NSH
keeps the draft so you can review the destination before sending again.
When you switch machines, NSH keeps any folder you explicitly picked or cleared
with the unsent draft. When the same chat is available locally and through a shared
workspace, NSH keeps the drafts and approval requests separate. If you lose access
to the workspace, NSH clears the selection. After a restart, **New chat** defaults to the last folder
where you successfully started a chat on that machine in that workspace.

When nothing is open, the editor area shows this machine's page, which offers **Create
project** and **Import projects**. Import projects opens a page of its own with the same choices as
the setup's Import sessions step: the Auto register switch, then every folder your local sessions ran
in that no project holds, labelled and filtered as in the setup. None is ticked to start with: tick
the ones you want, or **Select all**, then **Import selected folders**, which stays at the bottom of
the page. **Select all** includes folders discovered later on that machine. You can
untick individual folders to exclude them. NSH shows why some folders cannot be registered and keeps failed imports
selected so you can retry them. Two selected folders that resolve to the
same project count once in the result. Switching workspaces stops the batch after the current
folder. Turning Auto register on here
registers nothing until you leave the page, so you can switch it on and off without losing your
ticks. A worktree is counted under its repository. A folder that is already in a project stays where
it is, so importing again adds nothing. Import projects is for your **local workspace** only: a
shared workspace keeps its own projects, and the page imports nothing into one. A folder that is a project may publish its conversations to a
workspace the machine is shared with, which is why you may want Auto register off on a shared
machine: then none is added until you ask. A chat you start in
KAX registers its folder as a project, so it is always listed.

The engine lists sessions only in registered folders and their known worktrees. With no projects
registered, the chat list, search results and `kax ps` are empty. **Import projects** can still show local folder
paths, session counts and last activity without loading the sessions. The engine groups Git
subdirectories and linked worktrees under one main checkout in the import list. Removing a folder from the
registry hides its chats without deleting the conversations or files. Import it again to see them.

When you group chats by folder, a chat in a linked worktree appears under its registered folder
as soon as that machine reports its checkouts. You don’t have to open the chat first.

In a shared workspace, the editor area shows a **Start** page when nothing is open, with **Create
project** and **Search all chats**.

To get back to that page from an open chat, choose **Close chat** in the **⋯** menu at the right end
of the chat's title bar (in the workbench layout, press the × on its tab), or **Cmd+W** on macOS /
**Ctrl+W** elsewhere while you are
not typing in a text field. You can rebind the key under **Settings › Keybindings**. Closing only
closes the view: the agent keeps running, the chat stays in the sidebar, and clicking it opens it
again. If another chat is open in a tab, that one is shown instead of the start page. Cmd+W never
closes the window: on macOS, **Window › Close Window** is **Cmd+Shift+W**.

In NSH, choose **Settings › Keybindings**, select a shortcut and press its
replacement. Use Ctrl, Alt or Command with a key, or a function key on its own.
Escape cancels capture. **Reset to defaults** under the seven editable actions
restores just the shortcuts. Back and Forward visit previously opened chats
in the current workspace. While typing in the composer, you can still
navigate Back and Forward, open Search, and toggle the sidebar or rail.
Close chat leaves the text field in control.

File and folder pickers use a compact tree. Click a row to select it, and use its chevron
to expand a folder. Arrow keys move through the tree; Enter confirms the selection.
You can also type a path in the bar and press Enter to reveal it, including a hidden folder.
The picker browses the selected machine, so it works for remote machines too.

In NSH, open a folder or click a file in the machine browser, check the path
beside **Select**, then choose **Select** to confirm. To jump to a path, type it
and press Enter or choose **Go**. Switching accounts or losing the connection
closes the picker.

With Remote File Manager enabled on the chat's machine, choose **Workspace files**
in the NSH chat header (under **⋯** in a narrow chat). The Files tab starts in
the chat's working directory and keeps navigation inside it. Search filters
the current folder. Double-click an entry or select it and press Enter to
open it. Files open in a separate tab on the same machine.

To keep browsing across chats, open **Plugins**, select the machine and choose
**Open** on Remote File Manager. If the active project has several folders on
that machine, choose one. This tab stays with the chosen folder when you
switch chats. If there is no matching project checkout, the Store can still
open the current chat's working directory on that machine as a chat tab.

In NSH, choose **Pin plugin** on Remote File Manager to keep **Files** above
the chats for that machine. The shortcut opens the machine's only registered
folder directly or lets you choose from all its registered folders. To remove
it, hover over or focus the shortcut and choose **Unpin plugin**.

While the machine is offline, Files waits and resumes when it reconnects.
If the plugin is turned off, choose **Open Plugin Store** in the tab to
manage it on that machine.
If the chat ends or disappears, **Reopen for** followed by its directory
opens that directory as a project tab. The folder must still be within a
registered checkout on the same machine. If reopening fails, you can retry
from the original tab.

Open **Edit project** from **Projects**, the project's **⋯** menu, or its hover card. The settings
dialog leaves your current page open. **General** holds the project's name and delete action. For
local projects, deletion unregisters the child folders before the main folder and clears
the saved name. If the folder list changes during deletion, check it again before retrying. For
shared projects it also shows the owner. The owner can transfer ownership to a workspace member;
the former explicit owner goes back to their workspace role. Older projects without an explicit
owner use workspace ownership until the first transfer.

**Permissions** assigns roles to individual workspace members. Choose **Workspace role** to remove
a project-specific override. Project roles do not grant access to the machines where its folders live.

The chat list shows relay-visible chats from this workspace's attached folders on each machine.
A similarly named local folder, or the same path on a different machine, is not a checkout of the
project and does not bring its history into the workspace.

**Folders** shows:

- **On this machine**: type a path or use **Browse…** to add a folder on this computer. In the
  local workspace, **Choose from detected folders…** lists the
  folders sessions have run in and the folders of other projects. Filter by name or
  path, then group by location or parent folder. Use **Add** for each folder
  you want to include and **Done** when you finish. You can keep adding other folders
  while one is pending. **Escape** dismisses a move prompt without moving the folder.
  Close the picker to return to the path you typed in **Folders**.
- **On other machines**: the project's folders on every other machine, under each machine's name,
  so you can see the whole project. A machine that is offline is marked. These lists are read-only.

In NSH, use **Machine** to choose which online machine to edit in a shared workspace.
If two machines both have `/app`, removing one leaves the other registered. If the selected
machine disconnects, its folders stay visible and a typed path won't carry over to another machine.

Each folder on this machine has two ways to leave the project:

- **Take out of the project** (the folder icon) keeps the folder on the machine. In a shared
  workspace it stays registered on the machine and is no longer in the project. In the local
  workspace it becomes a project of its own. A local project's only folder does not have this
  button: that folder already is the project.
- **Remove from this machine** (**×**) unregisters the folder from the machine as well.

Neither one changes anything on disk. Taking out or removing the folder the project is named after
does not delete the project if it has other folders: the next folder takes its place, and the
project keeps its name.

**Delete project**, in General, asks before it does anything. In a shared workspace it
deletes the project for everyone in the workspace: its folder list and its members go, and its chats
stay but are no longer in a project. No machine's folders are unregistered. Project owners and
admins and workspace owners and admins can delete one. In the local workspace it removes all of the project's folders
from this machine, along with the project's name. Either way, no file is touched.

To group folders in the local workspace, you can also open a project's **⋯** menu and choose **Add
folder…**: pick a folder sessions have run in, a folder that is in another project, or **Browse…**
for any other. A folder is in one project at a time, so adding it moves it. A project whose only
folder moved away disappears. A project that still has other folders keeps them, and KAX asks
before taking a folder out of one.

A session in a **git worktree** — `<repo>/.claude/worktrees/<name>`, or one made with
`git worktree add` anywhere else on disk — is listed under the repository it was cut from, not as a
folder of its own. Adding a worktree folder adds its repository.

The header of a chat in a worktree has **Merge**, **Discard** (not on the repository's main
checkout) and **Open Review**. When the chat is too narrow to fit them beside its title, they move
into the chat's **⋯** menu.

In NSH, each action goes to the machine that hosts the chat. **Discard** asks that
machine to remove the checkout while keeping the branch. If the checkout is dirty
or still in use, the header shows the machine's reason for refusing. If you
switch chats while waiting, the reason appears when you return to that checkout.

### Managing a repository's worktrees

A worktree is a second checkout of a repository on its own branch. KAX surfaces merge, review, and
discard actions in the chats that use worktrees. Project settings does not manage worktrees.
You can review unused checkouts from the machine's home page.

Removing a worktree is refused while a chat is running **in it or in any folder inside it**: a
worktree can be cut inside another one, and deleting the outer one would take the running agent's
checkout with it.

#### Cleaning up idle worktrees

A worktree whose work is finished is marked **idle — can be discarded**. KAX marks it only when
all of these are true:

- no chat and no terminal is running in it (chats that ran there have ended);
- nothing in it is uncommitted or untracked, **including inside its submodules** — a changed
  `plugins/` checkout counts;
- every commit on its branch (and on any ref private to that worktree) is also on the repository's
  default branch or on a remote-tracking branch, and every commit in its submodules is on a
  remote-tracking branch — "on a remote" as of the last fetch, since KAX does not ask the remote;
- no file is hidden from git's change check (`assume-unchanged` or `skip-worktree`, which includes
  a sparse checkout), and no submodule that is not checked out still has its repository inside the
  worktree.

Files git ignores, such as build output, do not count as work. The main checkout and a checkout that
is missing on disk are never marked idle.

When any worktree is idle, the home page's environment check offers **Review idle worktrees…**.
The cleanup lists every idle worktree with its folder,
when it was last worked in and its size on disk (measured when the list opens). Untick any you
want to keep, choose whether to delete their branches as well (on by default, and safe here because
every commit on them is kept elsewhere), then confirm. The confirmation removes exactly the
worktrees that were ticked when you asked; one that turns up afterwards is not added. Nothing is deleted until you confirm.

Each worktree is **checked again just before it is removed** (the window between that check and the
removal is a fraction of a second, not zero). One that has gained a file, a commit or
a running chat since the list opened is skipped, and the reason is shown on its row. A worktree with
submodules can be removed this way even though plain `git worktree remove` refuses one, because
KAX has just checked that nothing in the submodules would be lost.

Changing worktrees needs the machine's owner or collaborator role on the active relay binding.
Anyone who can read the project can see the list. On a shared machine, the actions are not shown
to a reader who could not perform them.

### Game Preview

Enable **Game Preview** in the Plugin Store, then open it from the project's or
chat's plugin menu on the local Mac desktop. Enter a relative built-output folder
(default `dist`) and HTML entry (default `index.html`). **Inspect build** reports
its captured revision and size. **Play** captures the current public export and
renders it in a separate native game view. Inspect, Play and Reload capture
existing files. Only the local machine owner can use the player.

**Build and preview** first shows a desktop confirmation with the project, fixed
package-manager command, complete build script and chosen output folder/entry.
It requires a `package.json` build script, an installed package manager and the
project’s dependencies. Lockfiles select pnpm, yarn, bun, then npm. Review the
script before approving: it runs with your owner access, can change files and
use the network, and has no OS sandbox. Kax offers no dependency-install step,
but scripts and package managers can download or install code themselves.
Approval expires after one minute and applies once; changed manifest, lockfiles
or executable require another review. Other source files and dependencies can
still change after review. Output assets need relative URLs; for Vite set
`base: "./"` in the project’s configuration. Absolute `/assets/...` paths do not
resolve inside the player’s private serving path.

The build requests termination after five minutes and shows up to 64 KiB of
untrusted diagnostic text. Exit confirmation and filesystem cleanup may take
longer. **Cancel build** requests termination. Build or capture failure before
publication keeps the current player; successful output is captured before
replacing it. A lost finish reply or native attachment failure after publication
can stop the new player and does not restore the old one. Reopen explicitly
when completion is unknown. Build source
changes are not rolled back. Keep external writers stopped: the native writer
fence coordinates participating operations on this daemon, not every process.
If process exit is unconfirmed, custody stays held until daemon restart; inspect
the project and remaining processes before retrying. No build retries or hidden
playtests run automatically.

The revision shown while playing stays fixed. A source-change hint means the
current files differ from that capture. **Reload build** stops the old player,
captures again, and starts the new revision. **Stop**, closing the tab, hiding the
tab/document, disabling the plugin or losing its connection stops the run; Play
captures again when you return. Host menus briefly hide the game surface.

**Read game state** displays optional `window.kaxGame` v1 output, labelled
untrusted. Ordinary canvas games can play without that contract. Load completion,
a drawn canvas and a game's own `ready` value do not establish a successful
playtest. **Capture game** takes only this game's native view, with a 2,048-pixel
axis and 4 MiB PNG limit. It never captures the desktop or surrounding Kax UI.
The optional contract also accepts validated key, normalized pointer and reset
actions through its fixed input method; it receives no arbitrary script API.

**Comment on a spot** asks for confirmation before capturing the current game
view and stopping the run. Choose **Capture and stop** to annotate that still.
Use **Save comment** to keep the annotation and **Saved evidence** to reopen it.

**Record input** starts an explicit tape of trusted keyboard and pointer events
for the attached run. **Stop recording** returns at most 256 events over 10
seconds; **Replay input** dispatches that tape in order as synthetic events.
The tape is bounded and discarded on Stop, Reload, hiding the tab or closing
the preview. Its timestamps are retained for context, while replay makes no
timing, determinism, score or game-state claim.

After the native game attaches, **Read controls** inspects the optional
`window.kaxGame.controls` v1 descriptor. Supported games expose simulation
pause/resume, 1×/2×/4× speed, named seeded starts and typed value edits. These
affect only the cooperative simulation; arbitrary timers, audio, network and
other game code may continue. The plugin bundles an original runtime and small
static sample in its `live-controls` agent skill for games that opt in. The skill
does not authorize installation, builds or automatic game-source changes.

Apply changes values temporarily until reload. Each explicit command binds the captured run
and current schema, and the panel refreshes the game's reported state. An
acknowledgment alone does not prove the command's effect. Stale/invalid controls
become unavailable without stopping ordinary play; an ambiguous command is never
retried automatically. Read again before choosing another action.

Games may additionally declare an authored `data/values.json` or
`public/data/values.json` and its exact build-time file hash. **Read source
changes** compares the complete typed runtime values with that file and shows
old/new literals. **Save current values to source** saves only the previewed
changes, preserving the rest of the file. Missing, changed or unsupported source
leaves temporary controls available. A no-op preview offers no Save action.

Saving preserves the captured game and marks it stale. Rebuild the export with
the new source hash, then explicitly reload before saving source again. There is
no automatic build, reload or retry. If completion is unknown, read the source
file before another attempt. Stop external editors, shell jobs and sync writers
before saving; the shared custody fence coordinates native agent processes and
participating exclusive operations, not every filesystem writer.

**Reset, keep runtime saves** preserves the runtime's temporary save map.
**Reset and clear runtime saves** additionally requires explicit confirmation
naming this run and the exact declared save scope. It clears only that runtime's
bounded in-memory namespace, never browser-wide storage or game files. Reload
starts a fresh nonpersistent player. Seeded replay also requires matching initial
values, saves, callbacks, inputs and step sequence. Authored moment targets and
game-reported observations are shown separately; they are not playtest scores.

The player bounds document console output before game scripts run. Continuous document console floods and a
game that stops answering the native watchdog close that preview and show a reason. Fix the
game and explicitly reload the captured build to try again; nothing is retried automatically.
The desktop refuses another preview when its own physical footprint reaches 4 GiB and closes
previews at 6 GiB. These host checks do not measure a game's renderer CPU or heap.
The preview bridge also exposes a bounded `game.telemetry` reading for the host footprint and
guard counters without running code in the game page. Renderer CPU, heap and PID fields are
explicitly unavailable because WKWebView has no stable public per-view identity.

Only public static exports are supported. Keep credentials and private material
out of the output folder. This player uses fresh temporary WebKit storage,
restricted navigation, CSP and denied OS permissions; it has no OS network sandbox
or CPU/memory quota. Build scripts run separately with owner access. Development
servers, hot reload and hidden automated playtests remain separate work. See [limitations](known-limitations.md#game-preview).

## 3. Working with other people

Everything in this section needs **Settings › Experiments › Remote workspaces** switched on in the
desktop app ([Connectivity](#1-connectivity)).

Picking a workspace in the rail switches the view immediately. Workspaces on the same relay
account reuse the live connection. The chat list can load after the workspace changes. The machine
picker shows registered machines for the selected workspace, even when they're offline. In Local,
it shows your computer's hostname with a **This machine** badge and keeps the name visible during
reconnects. If the relay is unreachable, the **Relay network disconnected**
banner appears below the title bar. It dates the cached view, when available, and offers **Retry**.
After reconnecting, the app refreshes the session list so it can see chats created by other clients
while it was disconnected.

Saved relay accounts preload their workspace names in the background, so their workspace buttons are
visible in the rail while Local remains the active workspace.

### Inviting somebody to your workspace

There are three ways to bring people into a workspace:

1. **Reusable clickable invite links or single-use codes.** Open **Workspace settings… → Invite**
   (or **Invite people…** from the machine switcher), choose a role — **admin**, **member** or
   **viewer** — and create either a **reusable invite link** (with optional expiry and maximum use
   count, revocable at any time) or a **single-use invite** (expires after 15 minutes by default).
   - A reusable HTTPS link (`https://<relay>/join?code=…`) can be **clicked** in a browser: the
     `/join` page asks the visitor to sign in or register first (revealing nothing about the
     workspace beforehand), then offers to open the desktop app or redeem the link directly in the
     browser. It can also be pasted into the desktop app's **Join** tab.
   - A `kax://join?code=…&relay=…` link is text to **paste** into **Join a server** or **Add a
     workspace → Join** in the desktop app. See
     [known limitations](./known-limitations.md#sharing-is-desktop-app-first).
2. **Direct invitations by email.** In **Workspace settings… → Invite**, invite a teammate by email
   with a chosen role. They see pending invitations under **Invitations** and can accept or decline
   without exchanging a code.
3. **Public workspaces and join requests (opt-in).** When the relay enables public workspaces
   (`KAX_API_ALLOW_PUBLIC_WORKSPACES`), a workspace owner can mark a **Trusted relay** workspace
   **Public** under **Workspace settings… → General** with an optional description. **Private
   (end-to-end encrypted)** workspaces cannot be made public. Signed-in users on that relay
   can browse public workspaces and submit a join request for an owner or admin to approve.
   Approved requesters always enter as **viewer**, and public workspaces never grant automatic write
   access to shared machines — each machine's owner still controls machine permissions explicitly.

Only the workspace owner and admins can create invites, send invitations, or review join requests.
A workspace has one owner, so an invite can never grant ownership.
NSH shows the recipient and role after an email invitation succeeds. Approving
a public join request grants viewer access.

In NSH, copy a single-use code or link before leaving **Invite**. The page does not keep
those codes. If **Copy** fails, select the value and copy it manually. **copy requested**
means the system accepted the request without confirming the clipboard contents.
Reusable links show usage, expiry, and who redeemed them. Choose **Revoke**
to stop further use.

### Changing the workspace chat list in NSH

Open the machine switcher and choose **Workspace settings → Chat list**. Choose a machine
to group its chats by project or folder, sort by last response or creation date, and load
10, 25 or 50 chats at a time. Use Tab to move between groups and the arrow keys to
change the selected option. The date filter always uses recent activity. Pinned chats
and the selected chat stay visible even outside that range. The switch for chats started
by scripts and agents applies across machines.

**Connection** shows the endpoint for the context you opened. If you disconnect from a
relay, **Connect** uses that same account. If the account is unavailable or another account
is active, use **Choose account**.

In a shared workspace, settings open on **General**. Check your role, the workspace's
trust mode and its visibility here. Owners and admins can rename the workspace or edit its
description and visibility. **Public** lets signed-in users request access. A workspace
marked private for end-to-end encryption cannot be made public.

### Seeing who is in a workspace

Open **Workspace settings…** from the machine switcher. **Local settings** apply only to this
computer and contain **Chat list** and **Connection**. **Remote settings** are saved on the server
and shared with workspace members: **General**, **Invite**, **Machines**, and **Members**. Pick
**Members** to see who is in the workspace, their roles, and which of your machines they can reach.
Workspace owners and admins can change roles or remove members there.

In NSH, **Members** also lets owners and admins add someone from the server directory.
The machines listed under each person come from permission reports you can read. If a
machine belongs to someone else or a report could not be loaded, the page tells you how
many were omitted.

### Adding this machine in NSH

Select a shared workspace. If this computer is not already connected to that
workspace, choose **Add this machine** in the sidebar or in **Workspace settings
→ Machines**. For a trusted workspace, first confirm that the server can read and
drive sessions here. Adding a machine this way requires an owner or admin.

If an admin gave you a machine key, paste the key or its join link into the
**Join** tab of the workspace dialog. The key chooses the workspace. If the
server requires trusted access, review the consent prompt and submit again.

The sidebar’s **Add this machine** button opens a new chat draft on the added
machine. Settings and Join refresh the list without opening a draft.
An eligible stopped engine starts automatically; a running
engine picks up the new connection without interrupting chats.

### Naming a machine in NSH

Open **Machine settings → General**. **Machine's own name** sets the daemon's
default for workspaces that follow it. Clear the field and save to stop
advertising a default. Existing workspace names stay in place.

In the machine settings dialog, open **General** to change **Name in this workspace**.
Only the owner and workspace admins can rename a machine. **Reset to default**
restores the machine's own name and follows future changes to that name.

### Sharing a machine

Being in a workspace does not, by itself, let somebody use your machines. Sharing is explicit:

In NSH, open **Workspace settings → Machines**. On a machine you own, select
the lock to share it or the people icon to make it private. The icon follows the
relay’s saved state. Choose **permissions** to manage roles and individual grants.
Private workspaces require an owner-signed share list. NSH shows these permissions
read-only; use the Tauri desktop client with the account root key to change them.

1. Open the machine's settings and go to **Permissions**.
2. Turn on **Share this machine**. Until you do, it says **Not shared. Only you can see this
   machine.**
3. In the **Workspace roles** grid, set what each role may do; in **People**, set individual
   overrides. **No access**, **Read**, **Write**, or **Use role** for the workspace default.

A person's workspace role is only the **default** on your machine, not a minimum. Setting a person
to **No access** in **People** wins over everything else: they cannot use the machine, even if they
are the workspace's owner or an admin. Setting a role to **No access** in the grid takes the machine
away from everyone holding that role, except people you have given **Read** or **Write** by name.
The same goes for the saved, encrypted transcript archives of sessions that ran on your machine
(when a workspace turns archiving on): someone who has no access to the machine cannot open an
archive from it, see its details, or change its keys. To them it looks as if there is no archive.

Only you, the machine's owner, can change these settings. Workspace owners and admins manage the
workspace (members, invites, machine names), but they cannot change who may use your machine;
for them the **Permissions** page says *"Only this machine's owner can see or change its
permissions."* In a **Private (end-to-end encrypted)** workspace, every sharing change is also
signed with your account root key (an owner-signed share list); your machine verifies that
signature and only seals keys to sharees listed in it, so a compromised relay cannot grant access
to someone you did not sign.

The app shows you what a person can do in plain words: *"You can run and type here"*, *"You can
watch here, but not type"*, or *"no access"*.

The two roles that matter inside a session are **collaborator** (may type and approve) and
**observer** (may only watch). Both are enforced by the engine against identities the relay has
verified, so an observer cannot send even by tampering with their client.

The same roles decide what somebody may start and browse on a shared machine:

- **Starting a session** needs collaborator or owner. An observer cannot start one, resume a
  finished one or restart a running one.
- **Launch settings** that act outside the approval prompts are for the machine's owner only:
  environment variables, MCP servers, a custom API endpoint, and extra command-line arguments. A
  collaborator starts sessions with the model and approval mode they choose.
- **Browsing files** is limited to the projects and worktrees registered on the machine. A
  collaborator or observer cannot browse the folder of a conversation the machine discovered on
  its own, or a project registered at the home folder or the root of the disk (or a folder that
  links to either). The owner still can.

**Share collaborator only with people you would let run commands on this machine.** A
collaborator's agent runs as your user account, and they approve its tool calls themselves.
Observer is the role for people who should only watch.

### What collaborating looks like

Everyone allowed to see a session sees the same transcript, live, and every message shows who
sent it. Permission prompts appear to every viewer who may answer them, and the decision is shown
to all of them.

By default the session is a **shared queue**: anyone may send at any time, and the engine orders
messages as they arrive. An experimental **turn-lock** mode, which gives one person the
keyboard at a time, is under **Settings › Experiments › Turn lock**. It is off by default, and the
choice is per device.

### Sharing is desktop-app-first

There is **no `kax share` and no `kax users`** command. Sharing a machine and managing who is
in a workspace are done in the app, under the machine's **Permissions** page and **Workspace
settings…** in the machine switcher's menu. The CLI covers enrolling machines and running sessions; see
[install.md §9](./install.md#9-the-kax-cli).

## 4. Permission prompts

When an agent wants to run a tool, KAX asks the people watching. Any collaborator may **allow**
or **deny** it, and the decision is shown to the other viewers.

Two things to know:

- **A request waits for a human.** There is no deadline on the decision, deliberately: a slow
  approver must not become a denial. An unanswered request is held until something else ends it —
  the CLI withdrawing it, a newer request superseding it, no approver being attached, or the
  session ending — and in every case the tool does **not** run.
- **Approval interception is best effort.** KAX does not implement permissions; it intercepts
  the vendor's request and routes it. **An agent that decides by itself asks nobody, so KAX
  has nothing to route.** See
  [§7](#7-when-you-are-not-actually-asked-what-approvals-cover) for exactly when that happens and
  what tells you.

### Being told when a session needs you

The **bell** at the foot of the workspace rail opens a persistent notification inbox. It lists
unanswered questions and permissions (including native plan approvals), the latest unfinished plan,
ongoing background tasks, and recent session activity. Opening it marks activity read; **Mark all
read** also marks requests read, but requests keep their **Waiting for you** badge until answered,
denied or withdrawn in the session. **Clear read activity** removes read history without dismissing
outstanding work. Select a row to open its session; unavailable sessions cannot be activated.

The bell and supported OS app icons count unread entries plus requests still waiting for you.
The inbox keeps up to 200 entries per device, including read state across restarts, independently
of the OS notification mode. It records only sessions/events this window receives, and does not
connect to extra workspaces. Remote entries are hidden while remote features are disabled or their account is signed out.

NSH saves completion and error activity and read markers. It rebuilds questions,
approvals, plans and background tasks from received transcripts. Only sessions
listed for the current account and registered folders appear in the NSH inbox.
If a chat fails to open, the inbox stays open so you can select the same entry to try again.

KAX can also put a notification on your desktop when a session needs you:

- an agent **finished** its turn, or **stopped** before finishing;
- an agent is waiting for you to **approve a permission**;
- an agent **asked you a question**;
- somebody **@-mentioned** you.
- a running step has made **no progress** for longer than the threshold (see
  [When a step gets stuck](#when-a-step-gets-stuck)).
- a **background task**, such as an image generation, finished, failed or got stuck (see
  [Background tasks](#background-tasks)). Turn these off alone with **Settings › Notifications ›
  Notify about background tasks**.

Clicking the notification brings KAX to the front and opens that session, switching workspace if
it is in another one. Sessions started by scripts (see
[Sessions started by scripts and agents](#sessions-started-by-scripts-and-agents)) and subagents never
notify.

**Settings › Notifications** chooses when:

| Mode | Notifies |
|---|---|
| **Never** | not at all |
| **When KAX is in the background** (the default) | only while KAX is minimised, hidden or behind another window |
| **Always** | even while KAX is the window in front |

The choice is per device. If nothing appears, check that your operating system allows notifications
from KAX (on macOS, System Settings › Notifications; the first notification asks). In a browser
tab, the browser asks for permission when you pick a mode that notifies. Only the workspace the window is showing
can notify, and over a relay only the sessions you have open, except for mentions; see
[known limitations](./known-limitations.md#notifications-cover-the-workspace-you-are-in).

In NSH, **Never** still leaves requests and activity in the inbox. Switching
accounts or disconnecting a machine makes its old desktop alerts inactive.
If you previously turned off approval alerts, desktop notifications stay off
when you upgrade.

## 5. Where things are stored

Everything KAX keeps on a machine is in `~/.kax` (`%USERPROFILE%\.kax` on Windows), or in
`$KAX_CONFIG_DIR` if set. It holds your signing keys, account credentials, the list of enrolled
relays, the engine's session database and logs. **None of it is encrypted at rest** — it is
protected by file permissions only. What is in there, what the engine does to protect it, and what
that does not protect against, is in [state-directory.md](./state-directory.md).

The short version: an agent running as your user, or anything else running as your user, can read
it. That is true of the agent CLIs themselves too.

**Keep a copy of your recovery key off the machine.** Settings → Account → **Export recovery key**
(or `kax account export-recovery-key --out <file>`) writes it to a file for your password manager.
The file is your account, so store it like a password; a new device accepts it under **Use a recovery
key instead** when it asks for your recovery code. See
[state-directory.md](./state-directory.md#keep-your-own-copy-of-the-recovery-key).

A new Clerk account is shown a recovery code on its first device. Save it: signing in through
Clerk proves your identity but cannot unlock your KAX encryption keys on another device. Use
the recovery code, an exported recovery key, or approval from a device that holds the key.
Losing all three means losing access to the encrypted data; resetting a Clerk password cannot
restore it. Existing accounts linked by an operator keep their original recovery material.

For an account created with a local relay password, that password normally unlocks the key on
another machine, so a new account is not shown a code. Settings → Account → **Regenerate
recovery code** makes one.

**Sessions are not backed up anywhere.** They live on the machine that runs them. If that machine,
or that directory, is lost, the conversation's history is gone. This is deliberate in the alpha:
durable encrypted transcript archival exists in the codebase but is switched off, and the product
behaves as if it does not exist. See
[known limitations](./known-limitations.md#sessions-live-on-one-machine).

### Accounts in Secure mode

Earlier versions of KAX let you switch an account to **Secure mode**, in which your account
password is deliberately *not* able to unlock the account. That switch is gone, but an account that
chose Secure mode keeps it: KAX does not change it back for you.

Settings → Account says so under the server's name, with the note **Secure mode**. For such an
account:

- **Your password alone cannot unlock it on a new device.** Signing in on a new machine asks for
  your recovery code (or the exported recovery key file, under **Use a recovery key instead**).
- **Or approve the new machine from another device that holds the account's key.** Being signed in
  is not enough: a device that took **Continue without recovery** holds no key and cannot approve.
  On the new machine, choose **Continue without recovery**. It then appears on the device that
  holds the key under Settings → Account → **Machines waiting to be added**; check that the code
  matches, approve, and sign in again on the new machine to pick up the key.
- **Keep your recovery code or recovery key.** If you have none of the code, an exported recovery
  key, or another device that holds the key, the account cannot be recovered. On a device that
  holds it, Settings → Account → **Regenerate recovery code** makes a new code, and **Export
  recovery key** writes the key to a file.

The note is read-only. There is no setting that switches an account into or out of Secure mode.
Accounts that never chose it see no note; for them the password is normally enough on a new
machine when using local password login, and sign-in asks for the recovery code if the account's password copy of the key
is missing or out of date.

## 6. What the relay can see

This is the section to read before you use KAX for anything you would not paste into a chat
message that is stored on a server.

### Workspace trust modes: Trusted relay vs. Private (end-to-end encrypted)

Every remote workspace chooses a permanent trust mode at creation (in **Add a workspace → Create**
or `kax workspaces create <name> [--private]`):

- **Trusted relay (default).** Traffic is encrypted in transit and end-to-end sealed, and the relay
  operator is trusted to manage membership and (when `KAX_RELAY_GRANT_KEY` is configured) hold
  relay grant keys so new devices and browsers can open sessions and archives immediately. Because
  enrolling a machine into a trusted workspace trusts the relay operator with its traffic, KAX
  asks for explicit confirmation before enrolling — a checkbox in the desktop app, an interactive
  `[y/N]` prompt in a terminal, or `--trust-relay` in non-interactive CLI scripts.
- **Private (end-to-end encrypted).** Zero-trust mode. The relay sees only ciphertext and holds no
  session or archive keys. Private workspaces cannot be made public. Both your daemon binding and
  desktop client pin the workspace as `private` locally so a relay cannot silently downgrade it to
  `trusted`; switching a machine from a private workspace to a trusted one requires explicit
  re-enrolment. Sharing a machine in a private workspace uses an **owner-signed share list** signed
  by your account root key (`Permissions` signs and publishes updates automatically when this
  device holds your root key).

**What is encrypted.** Session content (everything the agent writes, everything you type, and
everything the agent reads) is encrypted end to end between KAX peers, in the client or the engine, with a
per-session key that is shared with the people allowed to see that session. In a **Private**
workspace (and on any relay without `KAX_RELAY_GRANT_KEY`), the relay forwards only ciphertext
and holds no key that can open a transcript, a prompt, a tool call, or a model reply. The same is
true of the TURN server when a direct connection is not possible: both carriers move the same
encrypted frames, so relaying costs you speed, never secrecy. The agent's own traffic to its vendor
is outside KAX entirely ([§1](#1-connectivity)).

**What the relay necessarily keeps in the clear.** Some things have to be readable for
discovery and routing to work at all. None of these are transcripts, and none of them are
content, but they are not nothing:

| What | Detail |
| --- | --- |
| **Accounts and identity** | Your email, your display name, your devices, and which workspace you belong to. |
| **Machines** | A machine's id, its public key, its name, its owner, its workspace, and when it was last seen. |
| **Sessions** | A session's id, which machine it is on, whether it is running or ended, and when it last changed. Its vendor and working directory travel in an encrypted field the relay cannot open. Even so, **the relay always knows that a session exists, on which machine, and when it changed**. |
| **Projects and folders** | Workspace project names. When you file a folder under a workspace project, the folder's **path on that machine** is stored in the clear. |
| **Sharing** | Which machines are shared with which users, and at what role. The machine's owner is on the machine's own record. |
| **Presence** | Who is viewing which session, and which users are online. |
| **Network** | The IP address you connect from. The relay sees it, as any server does, and may log it; it is not a stored field of any record above. |
| **Capabilities** | Which providers a machine can run. |

None of that is gated on the archival setting: it is how discovery works. So a relay, or anyone
who can read its database, can tell that a session exists on your machine and when it was used,
even though it cannot tell what was said. **Any promise that "nothing leaves your machine" is
false once you enrol a machine on a relay.** The only setup that keeps everything local is a
machine that has never been enrolled.

What the relay does *not* keep in distributed mode — or in encrypted archive mode without a
relay grant key — is the plaintext of any conversation or a key that can decrypt one. In
**trusted workspaces** where an operator enables relay-held keys (`KAX_RELAY_GRANT_KEY`), or
when a workspace owner explicitly enables **Relay · Raw** archiving, the relay can read archived
transcripts. The architecture behind this is in `DESIGN.md` §10.

### Session storage and archives

Workspace owners and admins configure session durability under **Workspace settings › Archives**:

- **Distributed (local only, default)** — transcripts stay on each daemon's disk and are never
  uploaded to the relay. Live session metadata (titles, machine presence, workspace membership)
  still reaches the relay, and losing the daemon's disk means losing those sessions. Switching a
  workspace from relay archiving back to distributed stops new uploads and leaves existing
  archives readable (frozen) until deleted by their owner or expired by retention.
- **Relay · Raw (plaintext)** — transcripts are uploaded unencrypted to relay object storage
  (TLS in transit, optional server-side encryption at rest) with per-chunk SHA-256 verification.
  No recovery keys are needed, and the server operator and workspace owner can read transcripts.
  Enabling raw mode requires explicit confirmation, and every raw or mixed archive displays a
  banner when opened.
- **Relay · Encrypted (end-to-end)** — transcripts are encrypted on the daemon before upload so
  object storage holds ciphertext only, with per-user / guardian / org-key recovery. Switching
  from `raw` to `encrypted` is non-retroactive (earlier raw chunks remain plaintext; new turns
  are encrypted). Once a workspace uses encrypted archives, switching back to `raw` is disabled.

In NSH, open **Workspace settings → Archives** to review archive usage and storage mode.
Owners and admins can change retention and quota there. If the archive list cannot be
read, refresh it before choosing raw storage. NSH shows each archive’s storage mode,
status, size, chunk count and last update. On your own archives, choose **Delete**,
check the session ID and confirm **Delete permanently** to remove the relay copy.

Choose **View** to read the conversation. NSH first looks for a portable transcript.
For Claude and Codex it can also read recent messages directly from archived chunks.
Choose **Load earlier messages** to expand the window up to 32 MiB. The viewer
is read-only and shows warnings for plaintext, mixed and partial archives.
For archives with a portable ATIF document, **Export as ATIF** saves a decrypted
ZIP containing `trajectory.json` and the retained images and files. Choose where
to save it in the system dialog.

If an encrypted archive offers **Recover with org key**, enter the opened
recovery shares for that archive and choose **Reconstruct**. Start with three
shares and use **Add share** if the organisation requires more. If the key has
rotated, you may need shares from an earlier generation. Close the viewer to
clear the entered shares.

Choose **Fork** to request a new session from an archive. Pick a target machine
and optionally enter a working directory on that machine. For encrypted or mixed
archives, connect to the target first so Kax can verify its saved key. A successful
request shows the new session ID. The target still has to restore the transcript.

Owners can permanently delete any of their own archived sessions (including frozen archives) from
**Workspace settings › Archives** or the archive viewer, and can set per-workspace retention
(`archiveRetentionDays`) and byte quotas (`archiveQuotaBytes`). Decommissioning a machine seals
its active archives as `partial` so surviving chunks remain readable and forkable.

For the hosted relay, the complete list of what is stored, how long it is kept and who else
handles it is in the [privacy notice](./legal/privacy-notice.md) (served at `/privacy` on the
relay); the rules for using it are the [beta terms](./legal/beta-terms.md) (`/terms`).

### Relay-only mode

In NSH, **Workspace settings → Connection** shows **Direct** for the local daemon,
**P2P** when every connected remote machine has an open WebRTC channel, and
**Relay** otherwise. The encrypted relay socket still handles session admission
and ordered chat inputs. **P2P** can include a TURN channel.

While viewing a remote workspace, use **Machine settings → Daemon** on the local
machine to change relay-only mode for that account. Enabling it on a live
connection asks before reconnecting. Disabling it allows direct connections
the next time you connect. Without TURN, relay-only mode uses the encrypted
socket and skips direct negotiation.

A direct peer-to-peer connection is faster, but it reveals your IP address to the other peer.
That matters when the people watching a session are not all trusted with each other's network
details.

**Machine settings → Daemon → Relay-only (hide IP from peers)** forces every connection
through the relay's TURN server, so no peer learns your address. Turning it on offers to reconnect
immediately. The CLI has the same thing per command: `kax spawn --relay-only` and
`kax attach --relay-only`.

It costs latency, and the relay still only ever sees ciphertext. It hides your address from
**peers**, not from the relay or its TURN server, which see the address every connection comes
from, as any server does.

### Leaving a workspace or a machine

`kax logout [relay-url]` signs one account out of a machine: it revokes that account's refresh
token and stops the machine acting as it. It deliberately keeps the device keypair, the machine's
enrolment and the running sessions — so it is a sign-out, not a way to un-enrol a machine. On a
machine holding several accounts, the CLI's relay commands take `--account <id>` to pick one
([install.md](./install.md#12-joining-a-relay-from-the-cli) lists them).

**Which relay sees a conversation, when one machine holds several accounts.** A folder added to a
workspace from a relay belongs to that relay enrolment, and the conversations started in it (by
KAX or in your own terminal) are shared there and nowhere else. A folder added only on this
machine has no owner. While every enrolment belongs to one account it is shared as before; once
the machine is enrolled by two different accounts, its conversations stay on this machine rather
than being guessed onto one of them. Add the folder from the workspace it belongs to, and new
conversations in it follow. To undo
an enrolment, delete `bindings/<bindingId>.json` under `~/.kax` and restart the engine
([install.md §12](./install.md#12-joining-a-relay-from-the-cli)).

### Downloading your data

To get a copy of everything a relay stores about your account, use **Settings › Account ›
Download my data** in the desktop app (one button per relay you are signed in to), or **Download my
data** at `https://<relay>/account` in a browser. You get one JSON file, named
`kax-account-export-<date>.json`: your profile, devices and sign-ins, workspaces and projects,
the machines you enrolled with their sessions' metadata, shares, invites, archives' metadata,
recovery material and the log of account changes about you.

End-to-end encrypted values are in the file exactly as the relay stores them, so they stay
unreadable without your keys. Password and token hashes, invite codes and other people's details
are not included; the file has an `excluded` list saying what is left out and why. No password is
needed, and a relay allows a few downloads an hour per account.

### Deleting your account

To remove yourself from a relay entirely, delete your account: in the desktop app under
**Settings › Account › Delete account...**, or in a browser at `https://<relay>/account`. Either
requires confirmation, and neither can be undone. Local accounts can confirm with their relay
password. Clerk users choose **Open account in browser** from the desktop's deletion controls,
or visit `/account` directly, sign in, and choose **Confirm with AlayaLab account** before
deleting. Confirm with the same account; choosing another account leaves the original account
signed in and refuses deletion.
In NSH, select **Delete account...** under the server you intend to leave. If another member
depends on a workspace you own, NSH lists the blocking workspaces. After deletion, NSH
removes the membership from the account list and keeps its local decryption keys.
The browser confirmation expires after five minutes. Deleting the KAX account does not delete
your AlayaLab/Clerk account. Deleting removes, on that relay:

- your devices and every sign-in: every copy of the app signed in as you stops working on that
  relay, and the membership has to be removed from it (the device you deleted from does that
  itself);
- the machines you enrolled, with their sessions -- other people lose access to them. Each machine
  keeps its local engine binding and goes on trying to connect with an identity the relay no longer
  accepts: run `kax uninstall` on it, or delete its `bindings/<bindingId>.json` as above;
- your session archives, and any workspace only you use;
- your membership of workspaces you share with other people.

Existing plugin releases stay available under their original publisher namespace. The namespace
stays reserved, and neither the erased account nor a trusted workflow can publish new releases
under it. The registry periodically removes the erased account's ID from its ownership and
publication records. Workflow publication provenance remains available.

It is refused, and nothing is deleted, if it would orphan or destroy something of other people's
(the refusal names the workspace and why): you are the only owner of a workspace other people use,
or the last member of one that still holds another person's machine or archive. Remove the other
members and what they left there, or ask the relay's operator. An administrator account is deleted
by the operator, not from the app. After deleting, your email address is free to register again as
a new account.

## 7. When you are not actually asked: what approvals cover

KAX's approval routing puts a person in front of a tool call, but only when the agent CLI
offers the tool call up for approval. An agent that decides by itself asks nobody, and then
KAX has nothing to route.

**Claude.** KAX starts `claude` with an empty `--setting-sources`, so your own
`~/.claude/settings.json` (and a project's `.claude/settings.json`) cannot switch approvals off in
a KAX session: a `"defaultMode": "bypassPermissions"` there does not apply. One tier is beyond
KAX's reach. A **managed policy** installed by an administrator is read by the CLI whatever
flags it is given. When the CLI reports that it is answering permissions itself, KAX shows an
error in the session naming the mode. You are told, not left with silence.

**Codex.** In **Ask for approval** (and **Approve for me**), KAX starts, resumes and forks every
Codex thread with the approval policy `on-request` and the **`workspace-write` sandbox**. Commands
that only write inside the chat's folder or the temporary directory run without asking. When the
sandbox stops a command, Codex asks to run it outside the sandbox; it is the model that asks, so a
reply can also just report the failure. In practice Codex asks first for:

- a write anywhere else;
- a command that needs the network (the sandbox has none). Codex usually tries it in the sandbox
  first, so the chat shows that attempt failing before the request;
- a write to `.git`, which is read-only in the sandbox, so `git commit` asks.

The `sandbox_mode` in your `~/.codex/config.toml` does **not** apply in a KAX session: a
`danger-full-access` or `read-only` there is replaced by `workspace-write`
([#1436](https://github.com/kax-ade/kax/issues/1436)). Your `[sandbox_workspace_write]`
table still does, so `network_access = true` or extra `writable_roots` there mean fewer prompts.
**If you want Codex to run with full access, choose Full access**: Codex's own `never` +
`danger-full-access`, whatever your configuration says.

**Antigravity.** KAX routes requests that `agy acp` sends and does not inspect Antigravity's
approval configuration. Computer-use calls, including screenshots, ask in chats with approvals on.

**And the obvious one.** A conversation's owner can choose **Full access**, and then nobody is
asked, by design. The approvals control shows it: *"Approvals are off for this conversation."*

If you rely on approvals as a control rather than a convenience, check the agent's own
configuration on the machine that runs the session. The full boundary, including what KAX
cannot exclude, is DESIGN.md §10.

## 8. Useful places

On launch, NSH tries once to start the default local engine if it is stopped
and safe to start. While it starts, the local workspace shows the address
and waits. If the connection fails, choose **Retry** or **Open settings**
to check the address. Custom addresses never trigger an automatic start.

In NSH, the sidebar checks the default local engine even while you use a
shared workspace. Select **Start engine** when it is stopped. If its version
differs from the app or its build is older, **Restart engine** shows how many
running sessions would end and asks you to confirm. A dismissed update notice
stays hidden until that engine restarts. Custom daemon addresses use **Connect**.

In NSH, **Machine settings → Daemon** also lets you start, stop or restart
the default local engine. **Disconnect** only closes this window’s connection.
**Stop daemon** ends running sessions. The confirmation resets if the daemon
or the number of running sessions changes. Use **Show full log** for up to
200 recent lines or **Open log folder** for the file. Changes to **Mirror
sessions started outside KAX** take effect at the next daemon start.

| To | Go to |
| --- | --- |
| See which path your connection takes | The transport chip beside the daemon address: **Direct** (the local engine), **P2P** (a WebRTC channel is open) or **Relay** (the relay is forwarding) |
| Restart the engine | **Machine settings → Daemon → Restart engine**. The app tells you how many sessions that will stop. |
| Recover an engine that is not responding | The sidebar notice **The engine on this machine is not responding → Restart engine**, or `kax daemon restart`. Both end the hung process and start a new one. |
| Check the version | **Settings → About**, or `kax --version` on the CLI |

## 9. When something goes wrong

**KAX reports failures out loud.** A card at the bottom of the window names what did not happen
and why, and offers a retry or a reload where one helps. Cards cover:

- settings that could not be saved;
- a sign-in or sign-out the machine did not record, naming the account;
- a machine settings or credential store that could not be opened at launch;
- workspace folders that would not update;
- older messages of a conversation that would not load;
- a formula renderer or the markdown preview controls that did not load;
- a message too large for the relay to carry;
- a shared key sealed by a key the app does not recognise.

A failed update check is the one that stays quiet on purpose. A short line in the side column says
the update feed could not be reached and that KAX tries again, because being offline is the
ordinary cause and it is not worth interrupting you for. An update that is already known stays
offered even if a later check fails.

[Known limitations](./known-limitations.md) lists what does not work in this alpha, including the
few controls that are visible but do nothing. [Troubleshooting](./troubleshooting.md) covers
symptoms and fixes: a stale build, an agent CLI KAX cannot find, a relay that will not answer,
and a session stuck on `starting`.

To prepare feedback, open **Settings → About → Prepare feedback**. Enter a subject and
what happened, optionally include the current diagnostics, and choose a screenshot from your
computer. **Review report** shows the redacted text; changing any field or attachment requires
another review. Screenshots are decoded and saved as PNG without the original filename or
metadata, but their visible contents are not redacted. Check the image before sharing it.
PNG, JPEG and WebP inputs are limited to 5 MiB and 16 million pixels.
In NSH, selecting **Include redacted diagnostics** reads the local log.
Wait for that read to finish before choosing **Review report**.

**Save report (.json)** exports the reviewed text and selected image locally. **Open issue
tracker** opens GitHub without sending the report; attach the saved file yourself. Nothing is
uploaded automatically. Closing the dialog discards its draft. Diagnostics arriving after review
are included only if you press **Review report** again.

If an NSH pane fails to render, use **Try again** to reopen that pane. You
can preview and edit diagnostics even if the engine is unavailable.

When you report a problem, include the diagnostics bundle: **Settings → About → Copy
diagnostics**, or the same button on an error screen. It shows you everything it will copy, and
lets you edit it, before anything reaches the clipboard. Common token shapes and paths under your
home directory are masked — but masking is not perfect, and the error screen does not know your
home directory at all, so read it and remove anything you would rather not share. KAX sends no
crash reports of its own. From the command line, `kax --version` and
`kax daemon logs --lines 50` cover most of the same ground.
In NSH, opening the preview starts a read of the local daemon log. Choose
**Refresh: newer details arrived** to replace the preview with the updated
report, including up to 50 recent lines. Refresh also replaces any edits,
so make your final edits before pressing **Copy**.
Issues go to <https://github.com/kax-ade/kax/issues>.

### Native writer custody during Git operations

A native build coordinator can reserve a folder while it changes Git state and publishes the
result. Starting or awakening a Kax agent in that folder, its parents or its children refuses
until custody is released. A session whose shutdown cannot be confirmed keeps the folder
fenced even after its chat stream ends. See [native writer custody limitations](./known-limitations.md#native-writer-custody) before retrying an uncertain operation.

### Godot pacing measurements

In **Game Preview → Godot pacing**, choose a Godot project folder relative to the
registered workspace (`.` means its root). **Read pace targets** reads
`data/pace.json`, falling back to `public/data/pace.json`. It captures the project
as data without executing it. Targets contain up to 24 named moments, with
`seconds` or `minutes` and `from: "start"` or `from: "round"`.

**Measure three profiles** opens a host confirmation naming the folder and exact
captured revision. Measuring runs the project's own `res://pace_bot.gd` and
`Pace` autoload with local owner access. A private copy keeps ordinary Godot
imports and bot saves out of the source project; this is not an OS sandbox and
project scripts can access other files or the network. Run only projects you
intend to execute. A changed capture requires another inspection and confirmation.

The bot is a Node with `player` (`busy`, `normal`, `casual`) and `seed` properties,
and an optional no-argument `finished` signal. `Pace.reset()` clears `marks`;
`Pace.step` is set to `1 / 60`. Report moments as
`marks[id] = {"at": secondsSinceStart, "round": secondsSinceRoundStart}`. Each
profile starts from a fresh captured copy and uses seed 123, fixed 60 fps and a
600 simulated second limit. An official stable Godot 4.7 editor is required;
installation is separate. There are no provider calls or automatic value edits.

The table compares each game/bot-reported time with its authored target: within
20% is **met**, otherwise **early** or **late**. A complete outcome without that
moment is **unreached**; missing/invalid timing or target is **unknown**. A valid
`minutes` value can supply a target when `seconds` is missing or invalid;
targets beyond six hours are treated as unknown.
A failed or incomplete run supplies no invented result. These reports do not
establish human play quality or device performance. The result identifies the
captured project revision, engine version, seed and simulation cap.

**Cancel measurement** stops the managed process group. Disabling the plugin,
disconnecting or losing owner access also cancels it; an abandoned tab loses its
10 second polling lease. A measurement has a 90 second total wall limit, a 30
second CPU limit per managed Godot process, a 16 MiB per-file output limit, a
256 descriptor limit and a 1 MiB limit for each stdout/stderr stream. These are
execution limits, not containment against malicious project code. The initial
capture permits up to 4,096 files and 256 MiB, rejects links, special files and dependency trees, and
excludes hidden entries.

### Native Codex image workflow

In **2D Asset Studio → AI & History → Run with**, choose **Native Codex · ChatGPT limits**.
Use **Check native Codex** to verify the local CLI's ChatGPT sign-in and advertised image
capability.

## Phone Check (desktop simulation)

In **2D Asset Studio → AI & History → Run with**, choose **Native Codex · ChatGPT limits**.
Use **Check native Codex** to verify the local CLI's ChatGPT sign-in and advertised image
capability. It spends no generation usage. Choose **Generate new asset** or **Modify current
image / selection**, describe one static image, and confirm the included-limit notice before
starting. No API key is used by this route, and failures never switch it to the API provider.

Review the candidate before accepting edits. **Retained native requests** keeps completed
results after closing and reopening Studio, and shows cancellation, quota and interrupted
outcomes. A restart does not replay unfinished work. Use **Review retained image** to download
it again, **Use as next reference** to guide a later image, **Place as reference** for the
reference folder, or **Import into Game Assets** for an explicit asset copy. Requirement
bindings and runtime integration remain separate catalogue actions. **Discard retained
request** removes Kax's retained result while preserving copies already placed in the project.
Native Codex originals remain in its own storage; manage those separately.

Inside a chat, **Ask agent to fix** re-reads that saved report and uses the normal confirmed delegation flow for the same chat. In a project, **Copy fix request** gives you text to paste into a chat. Review the changes, repeat the same check, then test on actual phones before making phone claims. See the [plugin README](../plugins/phone-check/README.md) for limits.

## Runtime leaderboard setup

In **Game Design → Runtime boards**, edit the Gear Zero declaration separately from the plans in
**Name & direction**. Choose `gear-zero-leaderboards.json` at the game root (Godot/static pages)
or `public/gear-zero-leaderboards.json` for a web build that serves `public/`. If both exist, the
root file takes precedence. Validation shows schema problems, localized board names and local
score checks. **Save runtime board file** changes only the selected project file; it does not
publish the game or submit scores. The game's code and exported build must still use the file.

Valid declarations fit within 16 KiB and contain 1–5 boards. Refresh keeps unsaved text and its
original game identity and both file versions. If another process changes either path, compare
the latest files and explicitly keep the draft against that baseline before saving.

## Gear Zero account and asset access

The Gear Zero plugins offer Production (`https://gearzero.ai`), Legacy production
(`https://zero.alayalab.ai`), Staging and local development. Credentials stay separate for each
origin; switching to Production does not reuse a legacy token.

In NSH, open a local project's **…** menu and choose **Asset Library** for
the folder you want to use. This requires the Gear Zero Assets plugin on
the local machine. Removing that folder or disabling the plugin closes
access to the library. Before buying an asset, review the account, environment,
price and balance in the desktop dialog. Buying does not import the asset.
To set a finite allowance, select a native build under **Generation budget**
and review its total, spending, holds and remaining coins. These dialogs
always ask, even with general plugin confirmations turned off. This project
editor cannot set a chat allowance or submit generation jobs.

From a local macOS connection, open **Asset Library** on the machine to browse, or on a project
to import. Gear Zero decides whether the account may browse/search the shared library. An account
with generation access can also enter a known **Asset ID** and open its own generated assets;
the server checks access to each ID. This does not enable generation in this panel.

Details show the current download cost and ownership. Previewing does not purchase an asset.
Import is enabled only when Gear Zero explicitly reports a zero cost and allows reuse. Positive,
missing or invalid prices disable import. Original bytes are checked for size and SHA-256, and
existing project files are never overwritten.

If the account supports coin billing, the wallet shows Gear Zero's balance and latest 20 valid
movements. Expand it to inspect the last read, then select **Refresh wallet** for a new read;
returning focus to the panel also refreshes. A failed read is labeled and never becomes a zero balance.
For a paid asset, choose **Review purchase**. The host shows a freshly read exact price, account,
environment and balance, and always asks before spending. Buying adds account ownership only;
choose **Import into project** afterwards. A failed download or local import does not refund a
purchase or remove ownership.

A lost purchase reply or restart will not cause an automatic repeat. Use **Refresh ownership**;
when Gear Zero reports a zero price, import may proceed. If it still reports a paid price, check
Gear Zero: this version refuses another submission for that account/origin/asset. It retains up
to 256 local purchase intents permanently, including successful purchases, across accounts and
environments. There is no cleanup UI; new purchases are refused if storage is full or unreadable.
General plugin approval settings never skip purchase confirmation. Coin-balance purchases remain separate from library purchases. Finite generation allowances apply to chats and native builds; message funding and automatic spending use their own reviewed controls.

On the local desktop, go to **Settings → Account → Gear Zero automatic spending**
to inspect the selected environment. The machine owner can review the account,
balance and environment before enabling spending without a total coin limit.
The decision survives restarts for that login. Disabling it stops new spending;
requests already accepted may still charge.

In a local NSH chat with Gear Zero Assets enabled, open **Message coins** to
review a proposed 0–200 coins per message. Each nonzero amount requires
approval. Zero records the accepted text for a later grant using exact words
from the message. Cancelling keeps the text available for an ordinary send.
If the result is uncertain, check the chat and receipt before trying again.
Attachments, mentions and terminal input use ordinary Send.

## Gear Zero generation allowances

Open Asset Library from the target chat or project on the local macOS desktop and connect your existing Gear Zero account. The server must advertise asset generation and coin billing. For a chat, expand **Generation allowance**, set a finite total from 0 to 200 coins, and choose **Review allowance** or **Review +50 coins**. A native build can be selected from its project under **Generation budget**. The host confirmation names the native chat, account, environment, existing spending, pending holds and resulting remainder. This grants a local spending limit; it does not buy coins or submit a job. The default is zero.

Generate an image, model, video or audio operation supported by the server price and capability response, or use the Gear Zero generation tools in that chat or build. Agent write-tool approvals still apply. Read an existing request to check its job; a new Generate click starts different work. Generated asset IDs can be opened in the library and imported separately.

Limits count prior spending and pending holds across restarts, lower limits and regrants. **Revoke allowance** stops new admission; already admitted requests may still charge. A changed login requires a new reviewed grant without resetting spending. A lost/malformed submit reply retains its hold and is never automatically submitted again. Only a matching, previously accepted job with a server-confirmed refund restores that amount, once. Check Gear Zero directly if no job ID was returned.

A purse belongs to one server, account and selected chat, build or message scope. Requests from a stopped/rebound agent registration cannot be newly admitted. The native journal retains up to 64 purses and 512 permanent request records (8 MiB); exhaustion stops new admission while keeping existing reconciliation and revocation available. There is no history eviction or reset button. Keep the daemon state when moving machines; deleting it loses the local limit and request history.

### Publish an uploaded game and review remix permission

In NSH, open **Gear Zero Sync** from the Plugin Store for a registered local
folder. You can close the editor while a sync runs. In the same project,
choose **View result** on a completed download or **View sync** on a banner
to return to that operation. Dismissing a notice leaves the files alone.

Open **Gear Zero Arcade** from the Gear Zero Sync plugin's Store entry. Select the game folder within your current project and refresh. Connect your account and upload a private playable version in Sync first; Arcade displays the checked account, environment, game, uploaded version, public version and remix setting.

Choose **Review public publication** to publish the current uploaded playable version. Kax asks for confirmation in its own dialog, naming the game, version, environment and account. Player notifications stay off. Uploading in Sync never starts this action automatically.

Choose **Review enabling remix** or **Review disabling remix** to change whether other players may remix the game. The server must advertise remix support and expose that game's setting, and your account must own the game. Help delivery cannot publish or change remix settings.

Each review expires after two minutes and can be used once. If the account, binding, game version, permissions or remix setting changes, refresh and review again. If Gear Zero does not confirm a write, Kax reports uncertainty; refresh to inspect the actual state before deciding to try again. No public action is automatically retried. OAuth setup remains a separate concern.

When a chat is running in another program, its locked composer shows a lock icon
and a bold status line. The icon buttons show their action names on hover or
focus, and the labels close when the pointer leaves. Process details appear
in the take-over confirmation. **Retry** checks its status again;
close the session in that program to continue here. **Take over** keeps the stop
confirmation (and the separate force-stop warning if needed). **Fork chat** opens
the branch confirmation to create a separate conversation without stopping the
original. The locked model picker shows reasoning from the session transcript, or
“Default” when the transcript does not provide it. NSH also shows the outside
program's recorded approval policy or permission mode when available. These
settings are read-only while the other program controls the chat.

The reasoning selector marks a catalog-provided default with **(default)**.
**Reset to default** selects that level. When the catalog supplies no default,
the implicit **Default** state shares the leftmost dial position with the lowest
effort; the reset control and Home key return to it. The lowest explicit effort
remains selectable by pointer or arrow keys.

## Review cloud source updates

Gear Zero Sync also offers **Merge cloud changes (review first)** for an existing
private project with a known source base. It prepares a three-way merge in a
private snapshot; resolve any conflicts and review the file list before choosing
**Apply reviewed merge**. This changes local files only. **Undo this merge** restores
the saved local files and source base while they still match the applied result;
a later successful upload ends this undo option. New local edits, stale cloud
versions or changed permissions require another review. Interrupted writes must
be recovered before another operation. Folder names that differ only by case
across versions require a consistent local rename before merging. The feature
requires an updated daemon and source service, and is unavailable in Help delivery.


## Review source upload limits

Sync and Help delivery measure source paths and sizes before copying. Uploads allow at most
20,000 source files, 256 MiB per file and 512 MiB in total. When needed, the **Source upload
plan** lists the included files and the reference files kept on your machine, with their actual
sizes. Review that list and choose **Confirm included and held-back source, then continue**.
Nothing is removed from your local project.

Only expendable files under `references/` can be held back: chat/link captures first, loose
references next, and sheets last, with larger files considered first. Notes (`.md`, `.txt`,
`.json`), dot paths, `references/key-frames/`, `references/screens/`, required source and paths
already present in the cloud are protected. If those files exceed a limit, the plan shows the
limit, actual totals and largest paths and blocks upload. Adjust the project or explicit
`.gitignore` rules, cancel the task and inspect again.

The accepted selection is saved with the operation. Changes to file identity or modification stamps (including same-size edits), paths, sizes,
scope or pinned cloud metadata require a new review; a file changed while copying is refused. Once a snapshot
is frozen, retries reuse it. Upload still replaces cloud source in the selected direction;
cloud-only files are not carried over, and build settings sent in the manifest add no source
file. The separate cloud merge action always examines its complete source scope.

A legacy source service without cloud path metadata keeps all references included. It cannot
automatically hold them back because it cannot prove which paths the cloud already holds.

### Assembled 2D character moves

In **Game Assets → 2D rigs**, open a thing whose `look.rig` names an assembled
picture rig. The things file can use entries keyed by thing ID or Kax’s array
layout; named moves can use a display-name object or an array. Kax reads
`data/rigs/<id>.json` beside the game's things file;
`public/data/` games use `public/assets/` pictures. Parts may name PNG, JPEG or
static WebP images, atlas regions, pivots, overlays and tints. Parented pieces
move together; picture stretch affects that picture only.

Choose a move tile, play or pause, step frames, scrub, or watch at half or quarter
speed. Data moves support turn, translation, stretch, visibility and part swaps.
A move's declared numeric dials preview immediately in this tool. **Save move
tuning** asks for confirmation and changes only those number literals in the
actual values file. It preserves the rig, pictures and unrelated values bytes.
The save refuses if the game, things, rig, pictures or values changed since
opening, if the workspace is read-only, or if the thing is Final. Your dial draft
stays available after a refusal; **Reload rig and values** explicitly discards it.
Up to 24 dial changes can accumulate before saving. Returning a dial to its loaded
value removes that pending change. Move switches retain unsent correction notes;
playing or changing tuning clears marks tied to an earlier pose.
**Reset tuning preview** returns to the last loaded values without writing.

Pause and click the selected picture to mark a spot, write a correction note,
then **Prepare move correction in chat**. This adds checked rig/move/frame/mark
context and unsaved preview values to the bound chat composer. Review the text
and press Send yourself. This data view does not attach a rendered picture or
record code-only moves. Saving values does not itself push them into a running
engine; the game must read its values file through its existing integration.

### Film named moves from a Web build

Enable Game Design 0.9.0 and open **Game Assets → Move films** from a writable
chat connected to a Mac daemon. Other daemon platforms explicitly refuse native
capture in this first scope. A thing's `moves` can declare named starts for either a code-only character
or an assembled rig. Choose the thing and named move, then **Film selected move**.
The machine owner confirms running the existing local Web build in a disposable
Chrome profile. The game must expose `window.__studio.demo(name)` and confirm
the chosen start with `{ok: true}`; the public studio shim is supported too.
Missing or refused named starts produce an error instead of a substitute film.

Build/export the game yourself before capture. Kax uses `gear-zero.build.json`'s
`outputDir`, the game's root `index.html`, or `public/index.html`; enter an
**Existing Web build folder** relative to the game to choose another folder,
then reopen the thing. Kax films that existing bundle, so rebuild it after
changing source code. It does not run package build commands or prove that a
bundle matches unbuilt source.

Kax freezes a private copy, starts the named move, waits 1.2 seconds, then
captures 30 frames nominally 100 milliseconds apart. The frame clock uses measured
capture times. A declared normalized move crop is respected and the longest
image edge is at most 480 pixels. Play or pause, seek, step one frame, or use half
or quarter speed. **Cancel filming** stops the disposable browser and worker. Reloading, opening
another thing or closing the view cancels active capture. If the frame loses its
connection before cancellation arrives, a five-second owner-status lease ends it.
Only the machine owner can start or cancel; a viewer cannot run game scripts.

If the move names a values group, its existing numeric values appear as dials.
Tuning affects only the frozen copy's values file (its existing URL when inside
the selected Web build, otherwise `data/values.json`); a game that embeds
values in a bundle must first be built to read that data file for tuning to show.
Refilm to see changed local values. The displayed film retains its own tuning.
**Save move values** confirms a change to at most 24 existing numeric literals
and preserves unrelated file bytes. Final/read-only things and changed
game/things/values files refuse the save. It invalidates older films; rebuild
or refilm as appropriate. **Reset local film values** discards unsaved tuning.
No values are broadcast to Live.

Pause, click the picture to mark a location, and write a **Film correction note**.
Each move retains its note and selected frame. Playback, seeking, tuning and
refilming clear marks that no longer describe the selected picture. Optionally
include a six-frame contact sheet. **Add visual correction to chat** asks for
local and host confirmation, verifies the current source and native cached
pixels, then creates a PNG and JSON receipt in the workspace's ignored
`.kax/attachments/` folder. Their paths and checked move/frame/timing/mark/tuning
context are added to the bound chat's unsent composer. Review and press Send
yourself. Changed sources refuse staging while keeping your note for review.

The cache holds eight current move films, replaces superseded refilms, and is
lost on daemon restart. Startup removes abandoned capture runs; staged attachments
remain on disk. Game scripts use the existing owner-access execution model.
The fresh profile and loopback server isolate capture state; protected workspace
execution is deferred. This feature does not launch Godot/3D projects directly.
