# Installing CADRE

Three parts, for three kinds of reader:

1. **[Install the app](#part-1-install-the-app)**: download, get past the unsigned-build
   warning, check the checksum, and start. This is all most people need.
2. **[Build from source](#part-2-build-from-source)**: for contributors, and for anyone who wants
   the `cadre` command line.
3. **[Run your own relay](#part-3-run-your-own-relay)**: for whoever hosts the server that
   people sign in to.

Once the app is running, the [user guide](./user-guide.md) takes over. Read
[known limitations](./known-limitations.md) before you depend on it.

---

# Part 1: Install the app

## Before you install: an agent

CADRE drives an agent CLI that is already installed and signed in on the machine. It never
signs in for you and never stores your vendor credentials. Install at least one:

| Agent | Install | CADRE looks for |
| --- | --- | --- |
| **Claude Code** | <https://docs.claude.com/en/docs/claude-code/setup> | `claude` on your `PATH`, the native `~/.local/bin` install, or an absolute path in `CADRE_CLAUDE_PATH`. On Windows an `npm i -g @anthropic-ai/claude-code` install works as-is: the app starts the `claude.exe` that npm's `claude.cmd` runs, because it cannot start the `.cmd` itself |
| **Codex CLI** | <https://developers.openai.com/codex/cli/> | `codex` on your `PATH` (or an absolute path in `CADRE_CODEX_PATH`) |
| **Antigravity CLI** (experimental) | <https://antigravity.google/docs/getting-started> | `agy` on your `PATH` (or an absolute path in `CADRE_GEMINI_PATH`) |

See [supported vendor versions](./vendor-versions.md) for the Claude and Codex version checks.

Sign in through the agent's CLI and check that it works in a terminal first. For Antigravity,
run `agy` and follow its sign-in prompts. CADRE starts Antigravity sessions through `agy acp`.
See the [Antigravity limitations](./known-limitations.md#vendors) for current feature support.

**Game Library** is bundled and enabled through the Plugin Store. Folder review needs an updated daemon with read-only project inspection and machine-owner access. Godot starters require Godot 4 to run; dependency-free Web starters open in a browser. Creating/adopting a game starts no agent. See [Game Library](./user-guide.md#game-library-starters-and-existing-folders).

**Game Design** is an optional bundled plugin. Enable it in the Plugin Store, then open it from a project or chat. It uses the existing Node service runtime and needs a game created or adopted by Game Library (or Game Ideas). No model, account or engine launch is needed to edit files. See [Game Design](./user-guide.md#game-design-in-project-files). The same package includes [Game Assets](./user-guide.md#game-assets-requirements-and-file-evidence); update both the client and daemon for its catalogue and [Toolbox](./user-guide.md#toolbox-drafts-and-local-result-versions) methods. Toolbox uses the same Node runtime and needs no additional provider account to save drafts or local snapshots. For [offline and imported model actions](./user-guide.md#offline-and-imported-model-actions), also enable **3D Asset Studio**, open the game root as its workspace and update the bundled plugin packages. The bundled 252-motion CC0 library and local GLB retargeting need no provider key or engine installation. Update both plugin packages and the client for offline search and in-memory previews. [Fixed local Blender mesh tools](./user-guide.md#fixed-local-blender-mesh-tools) additionally need a user-installed Blender 4.2–5.x on a local Mac connection; update the daemon and 3D Asset Studio package together. Cadre does not install Blender. Update client, daemon and plugin together for retained Blender receipts; private outputs last seven days, receipts thirty days, and recovery requires fresh confirmed review.
**Game Build** is bundled and optional in the Plugin Store. Flow/skill authoring and the Builds board need no model call; update Cadre and the plugin for native journal observations, text morning exports and report imports. Native observations require a connected local-owner registered project. Individual packaged-skill controls require an updated daemon; prepared work uses a normal chat provider when you press Send. See [Game Build](./user-guide.md#game-build-flows-skills-and-recipes). The project-scoped **Run Game Build** editor needs an updated macOS/Linux daemon, Git, a clean named branch and your installed Claude/Codex provider. Programs run as your local account with ordinary provider approvals; choose explicit check executables and arguments before accepting an unattended run. Native capture evidence, exact playable handoff and vision appraisals additionally require macOS and matching current Game Preview, Phone Check and Game Build plugins. Vision appraisals require an installed configured Claude provider and an explicit model; every paid turn requires its own host confirmation. See [coordinated execution](./user-guide.md#coordinated-build-execution).

Action thumbnail cards and individual motion previews require Game Design 0.5.0 and 3D Asset
Studio 0.3.0 together. They use the bundled motion data and need no network or graphics-model
generation. Older service inventories can still be searched as text.

[FBX intake](./user-guide.md#convert-fbx-for-offline-actions) requires Game Design 0.6.0,
3D Asset Studio 0.4.0 and the updated client. It uses public Three.js in an isolated browser worker;
worker ImageBitmap, OffscreenCanvas and FileReader APIs are required. No Blender installation,
provider account or native converter is needed. Unsupported browser APIs or FBX features cause an
explicit refusal.

**Game Ideas** is bundled and can be enabled in the Plugin Store. Its text assistance requires an updated daemon advertising idea support and an enabled Claude model in that machine’s **Prompt enhancement** settings. Browsing/editing a brief needs no separate account. A Godot handover creates starter files without launching Godot; install Godot to run the game. See [Game Ideas](./user-guide.md#game-ideas-before-creating-a-project).

To use conversation rewind, update both the desktop app and the engine on the chat's machine.
An older engine cannot provide recovery; update it if the preview never answers. Rewind
captures bounded file checkpoints for new managed turns on macOS, Linux, and Windows; older turns
keep project files unchanged. See [the rewind guide](./user-guide.md#rewinding-a-conversation).

Running a command from an assistant reply on Windows needs an updated desktop and engine,
and an explicitly unsandboxed daemon. It uses installed Git Bash (machine before user install)
or system Windows PowerShell; no separate shell download is required for the fallback.
The current Windows sandbox cannot preserve PTY handles, so its default protected launch refuses
these commands. See [reply commands](./user-guide.md#reading-what-the-agent-did).

You **do** need Node.js 22 or newer for Claude sessions: CADRE drives Claude through Anthropic's
Agent SDK, which runs on Node, and plugins need it too. Codex sessions do not. The installer
ships the SDK itself (as `claude-host/host.mjs`, beside the app), so there is nothing else to
install for Claude beyond Claude Code and Node. CADRE does not bundle Node. It uses the one on your `PATH`, or the setup tutorial's **Node runtime** page fetches
one into CADRE's own state directory for CADRE alone, leaving your system untouched. You can change
which Node it uses at any time under **Machine settings → Node runtime**.
Its executable selector follows the same format as the agent providers: choose automatic
discovery, CADRE's downloaded runtime, or a custom executable path.

For a Codex CLI with managed-daemon support, **Machine settings → Providers → Codex**
offers **Restart Codex app-server daemon**. It uses the Codex executable selected for that machine.

The notification inbox in the workspace rail works without OS notification permission. Desktop
alerts require OS permission, and app badges depend on platform support; see
[notifications](./user-guide.md#being-told-when-a-session-needs-you).

On a fresh desktop launch, a full-app tutorial walks through Appearance, Daemon, Node runtime, Agents,
and Import sessions. Choose English, Simplified Chinese or Japanese (日本語), or follow your device
with System. Choose mode and theme on that first page too; other appearance preferences remain in Settings. Daemon and runtime status include version information. Choose an
agent on the left and configure its connection on the right. Import sessions has an **Auto
register** switch, on for a new install and off for one upgraded from an earlier version: on, every detected local session folder becomes a project when
setup closes, and so does any detected later; off, import only the folders you select, or none. Existing resources are recognized.
Close it to set up later; the setup button in **Machine settings → Daemon**
reopens the full tutorial. Local Home offers a setup entry between chats. Upgrading an
existing installation does not automatically open the tutorial over your work.

## Supported platforms

| Platform | Download | Floor |
| --- | --- | --- |
| **Windows** x64 | `Gear.Cadre_<version>_x64-setup.exe` | Windows 10 1809 or later. WebView2 is installed for you if it is missing. |
| **macOS** Apple silicon | `Gear.Cadre_<version>_aarch64.dmg` | macOS 13 Ventura or later. macOS 12 refuses to launch the app ("requires macOS 13.0 or later"). |
| **Linux** x86_64 | `Gear.Cadre_<version>_amd64.AppImage` | glibc 2.35 and WebKitGTK 2.38 or newer: a fully updated Ubuntu 22.04+, Debian 12+, or current Fedora. |

**Not built yet:** Intel Macs and Linux on ARM. The update feed lists no build for either, so
those machines are offered nothing rather than something broken. `.deb`, `.rpm` and `.msi` are not
published either.

Why these floors: the app's window is the operating system's own web view, so the oldest
supported OS is the oldest one whose built-in web engine can run the app. macOS 13 is the oldest
release that ships Safari 16. Windows' WebView2 updates itself, so 1809 is simply the oldest build
Microsoft still services. On Linux, Tauri 2 needs `webkit2gtk-4.1`, which rules out Ubuntu 20.04
and Debian 11, and the AppImage is built on Ubuntu 22.04 so that its glibc floor stays at 2.35.
The reasoning in full is in
[`packages/client/src/platform/supported.ts`](../packages/client/src/platform/supported.ts).

## 1. Download

The **[download page](https://cadre-release.tc-imba.com/)** lists the current installers.
The current files require an authenticated GitHub account with access to the private
[releases repository](https://github.com/DASHUIBOJI/gear-cadre-releases/releases).
Each published version has its own `v<version>` tag.

Ignore the other files there. The `.sig` files, `Gear.Cadre.app.tar.gz` and `latest.json` are
what the built-in updater uses, not installers.

## 2. Check the SHA-256 checksum

The builds are unsigned, so the checksum is the one way to confirm that the file you have is the
file that was published. GitHub computes a SHA-256 digest for every file on a release. On the
release page, it is shown beside each download as `sha256:…`.

Compute the digest of your download and compare the two. They must match exactly.

```sh
# macOS
shasum -a 256 ~/Downloads/Gear.Cadre_<version>_aarch64.dmg

# Linux
sha256sum ~/Downloads/Gear.Cadre_<version>_amd64.AppImage
```

```powershell
# Windows (PowerShell)
Get-FileHash "$env:USERPROFILE\Downloads\Gear.Cadre_<version>_x64-setup.exe" -Algorithm SHA256
```

To fetch the published digests from a terminal instead of reading them off the page, use the
[GitHub CLI](https://cli.github.com/):

```sh
gh release view v<version> -R DASHUIBOJI/gear-cadre-releases \
  --json assets --jq '.assets[] | "\(.digest)  \(.name)"'
```

**What this proves, and what it does not.** A match means your file is byte-for-byte the one
published on that release, so it was not corrupted or swapped on the way to you. It cannot tell
you who built the file: only code signing does that, and signing is deferred until after the
alpha. If the digests differ, delete the file and download it again. If they still differ,
[open an issue](https://github.com/DASHUIBOJI/gear-cadre/issues) and do not run the file.

## 3. Install

### Windows

On Windows, use SDK or ACP mode; sandboxed PTY mode is unsupported. The agent sandbox needs a
separate, one-time UAC approval: press **Enable sandbox** in Quick Setup's **Daemon** step.
The same page offers **Uninstall sandbox**, or use
`cadre sandbox uninstall` before removing the app. Sandbox removal is separate from app removal
because its Windows account and network filters are shared with Gear Zero and other runtime users.

1. Run `Gear.Cadre_<version>_x64-setup.exe`. It installs for your user only, into
   `%LOCALAPPDATA%\Gear Cadre`, and needs no administrator rights.
2. **SmartScreen will say "Windows protected your PC".** This is because the installer is not
   signed. Click **More info**, check that the file name is the one you verified, then click
   **Run anyway**.
3. Your browser may warn first that the file "isn't commonly downloaded". In Edge, open the
   download's **…** menu, choose **Keep**, then **Show more → Keep anyway**. Other browsers have an
   equivalent "keep" action.
4. Start **Gear Cadre** from the Start menu.

### macOS

1. Open the `.dmg` and drag **Gear Cadre** into **Applications**.
2. Open it from Applications. Because the app is not signed by a registered Apple developer,
   Gatekeeper stops the first launch. What you see decides the fix:

   - **"Apple could not verify "Gear Cadre" is free of malware…"** (or "…cannot be opened because
     the developer cannot be verified"):
     - **macOS 15 Sequoia and later:** click **Done**. Open **System Settings → Privacy &
       Security**, scroll down to **Security**, and click **Open Anyway** next to the message about
       Gear Cadre. Confirm with your password, then click **Open Anyway** once more.
     - **macOS 13 and 14:** Control-click (or right-click) the app in Finder, choose **Open**, then
       click **Open** in the dialog.
   - **""Gear Cadre" is damaged and can't be opened. You should move it to the Trash."** The app is
     not damaged. macOS says this about a downloaded app that has no Apple signature at all.
     Remove the download quarantine flag in Terminal, then open the app normally:

     ```sh
     xattr -dr com.apple.quarantine "/Applications/Gear Cadre.app"
     ```

   You only have to do this once. Later launches open normally. Updates are downloaded by the app
   itself rather than by a browser, so macOS does not quarantine them.

### Linux

1. Make the AppImage executable, then run it:

   ```sh
   chmod +x Gear.Cadre_<version>_amd64.AppImage
   ./Gear.Cadre_<version>_amd64.AppImage
   ```

2. If it fails with an error about `libfuse.so.2` or FUSE, your distribution does not ship the
   FUSE 2 library that AppImages mount themselves with. Install it (`sudo apt install libfuse2` on
   Ubuntu 22.04 and Debian 12, `sudo apt install libfuse2t64` on Ubuntu 24.04,
   `sudo dnf install fuse-libs` on Fedora), or run the file with `--appimage-extract-and-run`.
3. Keep the AppImage somewhere permanent, for example `~/Applications`. The updater replaces the
   file in place.

## 4. First launch

The app starts its **engine** (the `cadred` background process) and shows a checklist, **Set up
this machine**: Engine, then Node.js, then Agent, then Folder. The [README's quick
start](../README.md#quick-start-about-five-minutes) and the [user guide](./user-guide.md) take
it from there.

The engine **keeps running after you close the window**, so that sessions keep working. It
stores its state in `~/.cadre` (`%USERPROFILE%\.cadre` on Windows). That directory holds your
signing keys and account keys in plain files, protected by file permissions only:
[state-directory.md](./state-directory.md) explains what is in it and how to protect it.

## 5. Updates

The app checks for a new version by itself. When one exists, a banner offers **Install and
restart**, **Later**, and (the first time) **Always install at launch**, which applies later
updates while the app starts, without asking. While the update downloads, the banner shows its
progress and can cancel it; **Download manually** opens the version's Releases page instead. See
[Installing an app update](./user-guide.md#installing-an-app-update).

**Updating the app never stops your running sessions.** The engine is a separate process, so it
survives the app being replaced. A second banner then asks you to restart the engine onto the
new version. **That step does stop every running session.** It tells you how many before you
confirm, and asks you to confirm even when it cannot count them. A stopped session's history is
kept, but continuing it starts a fresh `claude`/`codex` process that reloads the conversation.

## 6. Removing CADRE

Deleting the app is not enough: the background engine keeps running, and your data stays in
`~/.cadre`. Quit the app, run `cadre uninstall`, then remove the app.

```sh
cadre uninstall            # stop the engine, remove its login entry; keep ~/.cadre
cadre uninstall --purge    # ...and delete ~/.cadre, after naming the keys it would destroy
```

The `cadre` binary ships inside the app, so run it before you delete the app. On macOS it is at
`/Applications/Gear Cadre.app/Contents/MacOS/cadre`, on Windows at
`%LOCALAPPDATA%\Gear Cadre\cadre.exe`. On Windows the uninstaller offers to do this for you.

**[docs/uninstall.md](./uninstall.md) is the full guide**: per platform, what `--purge` destroys,
the webview data outside `~/.cadre`, and what stays on the relay (your machine's record and your
devices' records, which nothing here can delete).

---

# Part 2: Build from source

For working on CADRE itself, or for running the `cadre` CLI. The app you installed in Part 1
bundles the same `cadre` binary, but does not put it on your `PATH`.

> `<angle brackets>` are placeholders. Substitute a real value before running a command: in a
> shell, an unsubstituted `<…>` is a redirection and will error.

## 7. Prerequisites

| Need | Version | Notes |
| --- | --- | --- |
| Git | any | |
| Node.js | **≥ 22** | For the front end's build and tests. `engines.node` enforces the floor. |
| pnpm | **11.5.2** | Pinned by `packageManager` in `package.json`. Do not count on Corepack to provide it: some Node installs have no `corepack` on `PATH`. Install it however you like (<https://pnpm.io/installation>), as long as `pnpm --version` prints `11.5.2`. |
| Rust | stable | For `crates/`, which holds the engine and the CLI, and for the desktop shell. |
| Go | the version `services/api/go.mod` declares | `pnpm -r build` builds `services/api`, so the recursive build stops without it, even if you never run a relay. |
| Tauri prerequisites | per platform | Only for the native desktop window: <https://tauri.app/start/prerequisites/>. On Windows that means the MSVC build tools and WebView2. |

[CONTRIBUTING.md](../CONTRIBUTING.md) has the full toolchain notes, test commands and the
repository layout.

## 8. Clone and build

```sh
git clone https://github.com/DASHUIBOJI/gear-cadre.git
cd gear-cadre
pnpm install
pnpm -r build
cargo build --manifest-path crates/Cargo.toml -p cadre-cli
```

Both builds are needed. The desktop app runs the `cadre` binary built from `crates/cadre-cli`, and
its web view loads `@cadre/protocol` from that package's built `dist`. A checkout that is missing
either build breaks in ways that look unrelated: see
[troubleshooting](./troubleshooting.md#a-stale-build-makes-the-app-behave-like-old-code).

To confirm that the checkout is sound, run `pnpm test` (TypeScript and Go) and
`cargo test --manifest-path crates/Cargo.toml --workspace --locked` (Rust). CONTRIBUTING explains
what each one needs.

## 9. The `cadre` CLI

Nothing links `cadre` into your `PATH`. Define a wrapper, from inside the checkout:

```sh
$ CADRE_REPO=$(pwd)
$ cadre() { "$CADRE_REPO/crates/target/debug/cadre" "$@"; }
$ cadre --version
cadre <version> (commit <sha>, protocol <n>, <os> native)
```

`crates/target/debug/cadre` is also the first place a development build of the desktop app looks
for the binary. The `--version` line is the one to quote in a bug report. The wrapper lasts for
this shell only: to keep it, put the two lines in `~/.bashrc` (or your shell's equivalent), with
the checkout's real absolute path in place of `$CADRE_REPO`.

To use the binary bundled with an installed app instead, it is at
`%LOCALAPPDATA%\Gear Cadre\cadre.exe` on Windows and
`/Applications/Gear Cadre.app/Contents/MacOS/cadre` on macOS.

On Windows, from PowerShell rather than Git Bash, define the wrapper as
`function cadre { & "$env:CADRE_REPO\crates\target\debug\cadre.exe" @args }` after setting
`$env:CADRE_REPO` to the checkout's path.

There is **no `--help`**. Any unrecognised command, or `cadre` on its own, prints the full usage
to stderr. The surface:

| Command | What it does |
| --- | --- |
| `cadre --version` | `cadre <v> (commit <sha>, protocol <v>, <os> native)`, the line to quote in a bug report. |
| `cadre up [--port n] [--no-mirror] [--state-dir p]` | The engine, in the foreground. |
| `cadre daemon start\|stop\|restart\|status\|logs` | Detached engine lifecycle. Every verb takes `--json`; `logs` takes `--lines` and `--follow`. **Nothing supervises an engine started this way.** |
| `cadre daemon mirror [on\|off]` | Read or set whether the engine mirrors Claude and Codex conversations you started in your own terminal (read-only). On by default. It applies to the next engine start. |
| `cadre daemon enable\|disable` | Register (or remove) a per-user OS login entry. No admin rights needed. |
| `cadre login <relay-url>` | Sign in as a human: approve the device code in the browser this opens. |
| `cadre login <relay-url> --key <auth-key> [--trust-relay]` | Enrol **this machine** into the workspace the auth key was minted for. Pass `--trust-relay` in non-interactive scripts when enrolling into a trusted-relay workspace. |
| `cadre logout [relay-url]` | Sign one account out. Keeps the device keypair, this machine's enrolment and running sessions. |
| `cadre bindings` | List this machine's relay enrolments. |
| `cadre machine add [--trust-relay]` | Enrol this machine into a workspace you already belong to. Prompts for confirmation on trusted-relay workspaces unless `--trust-relay` is passed; private workspaces need no prompt. |
| `cadre accounts list\|upsert` | The accounts signed in on this machine. |
| `cadre provider-accounts [--state-dir p] create\|list\|login\|select\|retire` | Isolated Claude/Codex logins; login runs locally. Owner controls and quota are also in Providers. Separate from relay accounts. See [provider accounts](./user-guide.md#separate-provider-login-accounts). |
| `cadre workspaces [create <name>]` | List or create workspaces. |
| `cadre invite [list\|revoke <keyId>]` | Mint, list or revoke workspace auth keys (see [§13](#13-adding-people-and-machines)). |
| `cadre ps [--url <relay-url>] [--account <id>] [--timeout-ms <ms>]` | Every machine you can reach and the sessions on it. Online machines are queried in parallel; `--timeout-ms` bounds the wait after relay discovery (default 5,000 ms). |
| `cadre attach <sessionId> [--account <id>] [--relay-only]` | Join a session that is already running, here or on another machine. |
| `cadre session history <sessionId> [--machine <id>] [--before <cursor>]` | Read a page of the stored conversation as JSON. |
| `cadre session send <sessionId> [--machine <id>] --text <message>` | Send one message and wait for the daemon's delivery receipt. |
| `cadre session watch <sessionId> [--machine <id>] [--from-seq <n>]` | Stream replay and live updates as one JSON object per line. |
| `cadre spawn --vendor claude\|codex [--machine <id> [--account <id>]] [--relay-only] …` | Start a session, locally or on another machine through the relay. |
| `cadre run claude [-- <claude args>]` | Launch the real Claude CLI under an engine-owned terminal, with yours attached. Needs a TTY. Claude only. **Outside the alpha's scope**: terminal (PTY) sessions are [not supported](./known-limitations.md#not-in-the-alpha) in this release. |
| `cadre uninstall [--purge] [--yes]` | Stop this machine's engine and remove its login entry. `--purge` also deletes the state directory, after naming the keys it holds and asking you to type `delete`. See [uninstall.md](./uninstall.md). |

**Several accounts on one machine.** Every verb that talks to a relay (`ps`, `attach`,
`spawn --machine`, `session … --machine`, `invite`, `workspaces`, `machine add`, `login --key`) acts as the active account
unless `--account <id>` names another (or `--url` names a relay holding exactly one of your
accounts, which selects that one); `cadre accounts list` prints the ids. With two accounts on
one relay, `--account` is the only way to choose between them. The account is chosen once, when the
command starts, so switching accounts in the desktop app does not move a command already running.
Every account failure exits 1 and names the account: none signed in, an active account that was
signed out or cannot be chosen, an id this machine does not hold, and a device the relay revoked
("account <id> was revoked on this device by <relay>" — sign in again with `cadre login`).

For `cadre session` commands, `--machine` selects the machine ID from `cadre ps --json`.
In that mode `--url` is the relay URL. Without `--machine`, the commands use the local
daemon and `--url`, if supplied, is its WebSocket URL. Use `--state-dir` for an isolated
daemon or relay account. See [multi-machine development](./multi-machine-development.md)
for the two-machine smoke runner and the difference between a history cursor and a live sequence.

**Sharing a machine and managing people are desktop-app features.** There is no `cadre share`
or `cadre users`: see [known limitations](./known-limitations.md#sharing-is-desktop-app-first).

## 10. Your first session from the CLI

No relay, no account, no network. Two terminals:

```sh
# terminal 1: the engine, in the foreground
$ cadre up
... a JSON start banner ...
cadre daemon listening on ws://127.0.0.1:7878
```

```sh
# terminal 2
$ cadre spawn --vendor claude --permissions prompt
```

Type a message and press Enter, and the transcript streams back. `--permissions prompt` asks
you `approve? [y/N]` for each tool call. `allow` and `deny` answer every prompt for you
instead.

`spawn` **exits when stdin closes**, so `echo hi | cadre spawn ...` sends the line and quits
before any output arrives. It is an interactive command.

To run the engine in the background instead:

```sh
$ cadre daemon start
running  ws://127.0.0.1:7878  pid <pid>  port 7878
  origin     started by the cli
  versions   cadred <version>  protocol <n>
  state dir  ~/.cadre
  log        ~/.cadre/logs/daemon.log
  vendors    claude, codex
  bindings   (none)

$ cadre daemon status
$ cadre daemon logs --lines 50      # add --follow to stream new lines
$ cadre daemon stop
```

`daemon start` and `daemon restart` wait up to `--wait` milliseconds (15000 by default) for the
engine to answer. An engine that has not answered by then is still starting, not failed: the
command exits 0 and prints `starting` (`"state": "starting"` with `--json`). Run `cadre daemon
status` to see when it is up, and `cadre daemon logs` if it stays that way: a step of the start
that runs long writes a `still starting: …` line there. An engine that failed to start makes the
command exit nonzero instead.

`vendors` lists what this machine can actually launch: a vendor CADRE supports *and* an
executable it found for it. A supported vendor whose CLI it cannot find is reported on a separate
line, with the reason.

If Claude is reported unavailable because "the Claude host script was not found", the install is missing the part of CADRE that drives Claude. Installers 0.2.20 to 0.2.22
shipped without it; reinstall from a newer installer. The desktop app shows the same reason under
**Claude unavailable** in the new-chat provider menu and at the top of **Machine settings → Providers → Claude**.

**Nothing supervises an engine started this way.** If it dies, it stays dead. `cadre daemon
enable` registers it to start at login. Read the `restarts` line it prints, because what it
promises differs by platform, and `cadre daemon status` prints it again.

The engine requests idle-sleep prevention while managed agent turns and integrated plugin jobs
are running. Detached Unreal runners own their request until completion or a six-hour limit. Linux needs
`libsystemd.so.0` and logind permission; failure is recorded in `cadre daemon logs` and does not
stop a chat. Set `CADRE_KEEP_AWAKE=0` in the engine's environment before starting it to opt out.
See [sleep prevention](./user-guide.md#keeping-the-working-machine-awake) for scope and OS limits.

## 11. The desktop app from source

```sh
pnpm --filter @cadre/client dev          # the GUI in a browser, at http://localhost:3000
pnpm --filter @cadre/client tauri dev    # the native window (needs the Tauri prerequisites)
```

Point a browser build at your engine under **Machine settings → Daemon → Daemon URL**
(default `ws://127.0.0.1:7878`). The engine's start/stop/restart controls exist only in the
native app. In the browser build you manage the engine from a terminal.

To build an installer:

```sh
pnpm --filter @cadre/client tauri build
```

That builds the web bundle, builds and packs the `cadre` sidecar and the Claude host
(`claude-host/host.mjs`, with Anthropic's Agent SDK inlined), and writes the installers under
`packages/client/src-tauri/target/release/bundle/`. The release build fails if the Claude host is
missing from the bundle, because an app without it runs with Claude disabled. To build without it
locally, set `CADRE_BUNDLE_CLAUDE_HOST=0`; a build carrying the release feed URL refuses that. A local build has **no updater**: that needs
the feed URL and public key that only the release workflow supplies, and without them the app
contacts nothing. The first Windows build downloads the WiX and NSIS toolchains from
`github.com`. On a network that cannot reach it, the build fails with a bare `failed to bundle
project: timeout: global`, several minutes after the Rust build succeeded. How releases are cut
is in [CONTRIBUTING.md](../CONTRIBUTING.md#releases).

## 12. Joining a relay from the CLI

There are two enrolments, you need both, and the order matters:

| | Command | What it enrols | Where it writes |
| --- | --- | --- | --- |
| **1. Human** | `cadre login <relay-url>` | you, so that you can list and attach to machines | `~/.cadre/user.json` |
| **2. Machine** | `cadre login <relay-url> --key <auth-key>` | this machine, so that its engine can be reached | `~/.cadre/bindings/<id>.json` |

The order is enforced. Redeeming the auth key is what makes *you* a member of its workspace, so
a machine enrolled before anyone signs in would join a workspace its owner cannot see. The key is
single-use by default, so there would be no second try. `cadre login --key` therefore refuses in
that state rather than spend the key. `--machine-only` is how you say that a headless machine is
meant to be enrolled with nobody signed in on it.

**First, have an account on that relay.** Registration is self-serve, at the relay's `/register`
page or from the desktop app's **Create account** tab.

```sh
$ cadre login https://relay.example.com
```

This opens a browser at the relay's `/device` page, where you approve a short code. The CLI waits
until you do. Then, with an auth key from whoever administers the workspace:

```sh
$ cadre login https://relay.example.com --key <auth-key> --name my-desktop
paired as machine <machine-id> in workspace <workspace-id>; config written to .../bindings/<id>.json
you are a member of workspace <workspace-id> as member; `cadre ps` should now show this machine

$ cadre daemon restart        # so the engine picks the new binding up
```

A `bindings` line in `cadre daemon status` that names your relay means the engine is dialling
out to it. It does **not** mean the relay answered: see
[troubleshooting](./troubleshooting.md#the-relay-is-unreachable).

To undo an enrolment, delete `bindings/<bindingId>.json` under `~/.cadre` (the id is the first
column of `cadre bindings`) and run `cadre daemon restart`. `cadre logout` is a different
operation: it signs an *account* out and deliberately keeps the enrolment.

---

# Part 3: Run your own relay

The official relay is the default in the app. To host your own, the self-host stack is in
[`deploy/`](../deploy/). **[deploy/README.md](../deploy/README.md) is the reference**: services,
TLS, TURN, backups, and which service serves which path. The short version:

```sh
cd deploy
cp .env.example .env      # then fill in real values
docker compose up -d --build
```

The stack terminates TLS itself. `caddy` is the only service published on a public interface,
and everything is served from `https://<CADRE_RELAY_DOMAIN>`. That needs a DNS name resolving to
the host, and inbound `:80` and `:443` (`:80` carries the ACME challenge). Two settings the
sign-in path depends on: **`WEB_BASE_URL`** must be the public `https://` URL, on the same host as
`CADRE_RELAY_DOMAIN` (the device-login page is built from it). **`CADRE_API_SIGNING_KEY`** must be
32 base64 bytes (`openssl rand -base64 32`): it is the key every token is signed with, and there
is no fallback.

The template ships **`CADRE_API_DEPLOYMENT=public`**, so `cadre-api` also refuses to start
until registration is guarded: **`ALTCHA_HMAC_KEY`** (`openssl rand -hex 32`), and email
verification over real SMTP (**`SMTP_URL`**, **`EMAIL_FROM`**; the template already sets
`CADRE_API_REQUIRE_EMAIL_VERIFICATION=true` and `EMAIL_TRANSPORT=smtp`). With no mail server,
comment out those two lines and leave `SMTP_URL`/`EMAIL_FROM` unset: a public relay then starts
with email verification **off** and warns about it on every boot. A relay strangers cannot reach
can set `private` instead; `deploy/README.md`, "A public deployment", has all three.

People then choose **Use a custom relay** in the app's sign-in dialog and enter your domain.

**Clerk is optional for a self-hosted relay.** With no Clerk settings, local email/password
sign-in stays enabled. Set `CADRE_CLERK_ISSUER`, `CADRE_CLERK_CLIENT_ID` and
`CADRE_CLERK_CLIENT_SECRET` to enable both methods (`CADRE_API_AUTH_MODE=mixed`), or set
`CADRE_API_AUTH_MODE=clerk` to allow only Clerk. Register a separate confidential web OAuth
application for CADRE with the exact redirect URI `<WEB_BASE_URL>/auth/clerk/callback`.
The official relay uses the Clerk-only deployment policy. See
[Clerk login](../deploy/README.md#clerk-login) for configuration and existing-account migration.

## 13. Adding people and machines

On the official relay, people sign in with an AlayaLab account through Clerk. On a self-hosted
relay with local login enabled, people register themselves at `/register` or in the app, and follow the verification link they
are mailed (on a deployment with verification on; with it off, the account is usable at once and
nothing below about links applies). The verification page confirms the result before you sign in.
Each link can be used once and is valid for 24 hours. A sign-up that is not confirmed
by then is removed, and its address can be registered again. If someone else registered your
address and never confirmed it, you do not have to wait: choose **Reclaim it** on the register page
(or **Someone else registered your email address?** on the login page), and follow the link mailed
to the address within an hour. It replaces the unconfirmed account with one under your own password;
a confirmed account is never replaced. Addresses are not case-sensitive:
`Ana@example.com` and `ana@example.com` are one account. To bring them into a workspace, the
desktop app's **Invite people…**, in the machine switcher's menu, creates an invite link at a role
(admin, member or viewer).

For a **headless machine**, or from scripts, mint a workspace auth key with the CLI. Sign in as a
human first (§12), then create a workspace once and mint one key per machine:

```sh
$ cadre workspaces create Dev             # trusted relay (default); add --private for zero-trust E2E
created workspace Dev (<workspace-id>); you are its owner

$ cadre invite --name bob-laptop
minted an enrollment key for workspace Dev (<workspace-id>)
  role member   single use   expires <time>
run these on the machine being enrolled - the relay keeps only a hash, so this is the only time the key is shown:
  cadre login https://relay.example.com
  cadre login https://relay.example.com --key <auth-key> --name <machine-name>
```

When enrolling into a **trusted-relay** workspace from an interactive terminal, `cadre login --key`
and `cadre machine add` prompt for confirmation (`[y/N]`) that the relay operator is trusted with
this machine's sessions; pass `--trust-relay` in headless scripts. Enrolling into a **private**
(`--private`) workspace never needs `--trust-relay`.

Hand those two lines to the person enrolling the machine. The key is a bearer secret: whoever
holds it can enrol a machine into that workspace, at that role, until it is used or expires. So:

| | |
| --- | --- |
| **Single-use by default** | `--uses <n>` raises the limit. The CLI refuses `--uses 0` (unlimited), because a key with no use limit is a standing secret, and this one travels over chat. |
| **Expires in an hour by default** | `--ttl 30m`, `2h`, `7d`, or seconds. The relay refuses anything over **30 days**. |
| **Scoped** | To one workspace and one role (`--role admin\|member\|viewer`, default `member`). The relay refuses `owner`. |
| **Revocable** | `cadre invite revoke <keyId>` stops further enrolments at once. `cadre invite list` shows every key and its state. |
| **Not recoverable** | The relay stores only the key's SHA-256. Lose it and you mint another. |

Revoking a key that was already redeemed does **not** un-enrol the machine. A leaked key buys the
finder a workspace membership, not just a machine, and `cadre login --key` leaves the key in the
recipient's shell history. A short `--ttl` limits all three. `deploy/README.md` covers this in
more depth, including why a relay you hand keys out for needs TLS.

## 14. Gear Zero generation

Gear Zero generation additionally requires a Gear Zero server/account that exposes generated assets, asset generation and coin billing. It uses the existing local macOS account connection; each native chat and build starts with a zero local allowance and requires a reviewed finite grant in Asset Library. For a build, open Asset Library from its original project and select the native build under **Generation budget**. For per-message funding, enable **Review message coins on Send** in the SDK composer’s **Message coins** control. A zero-coin Send records accepted exact words for later spoken review; a nonzero proposal requires its own host confirmation. Message receipts and their spending history live in the same daemon state profile. No separate OAuth setup is added by this feature. To opt into unlimited automatic generation spending, use **Settings → Account → Gear Zero automatic spending** on the local macOS desktop after connecting the account. This is off by default and requires a separate host review naming the account, environment and machine. It applies to the current login across restarts; a changed login needs another review. Disable it in Settings to stop new automatic spending. Finite grants remain the default.

---

When something breaks, start at [troubleshooting.md](./troubleshooting.md). When you are done with
it and want it gone, [uninstall.md](./uninstall.md) covers the daemon, the login auto-start entry,
`~/.cadre` and what stays on the relay.

Sprite Actions uses the browser's local image/video decoder; no FFmpeg install or new provider key is required. See [supported sources and limits](./user-guide.md#sprite-actions-in-2d-asset-studio). Generated grids use Asset Studio's existing configured image provider and cost confirmation.
For Asset Studio's native subscription image option on macOS/Linux, install a current Codex CLI
and sign in to it with ChatGPT. **Check native Codex** verifies sign-in and image capability;
an API-key Codex account is refused by this route. Gear Zero sign-in is separate. See the
[image workflow](./user-guide.md#native-codex-image-workflow) for usage and limits.
### Optional Game Preview

Game Preview is disabled initially. Enable it in the Plugin Store on the local
Mac desktop, then open it from a project or chat. Play needs an existing static
HTML export. **Build and preview** additionally requires an installed npm, pnpm,
yarn or bun and the project’s existing dependencies and `package.json` build
script. Cadre adds no dependency-install or development-server action; the
reviewed project script or package manager can itself download or install code.
The build runs with your owner access, outside a sandbox. Export assets must use
relative URLs (for Vite, configure `base: "./"`).
Browser, relay, Windows and Linux connections show an unavailable state. See
[the player guide](user-guide.md#game-preview) for controls and limits.

Cooperative Live controls require the game to integrate the plugin's bundled
`live-controls` runtime/skill or the matching versioned contract. This installs
no engine or build tool and never starts a build or wipes saves automatically.

The native player bounds console output before game scripts run and closes an
unresponsive or continuously logging preview. Reload remains explicit. Host
physical-memory admission does not provide a renderer CPU or heap quota.
Updated build coordinators require a matching daemon and bundled Claude host for [native writer custody](./known-limitations.md#native-writer-custody). An older host cannot confirm managed Claude shutdown, so custody remains fenced.

Source persistence is optional: a cooperative game must declare the supported
values-file path and the exact source hash used by its build. The Live panel
provides separate explicit preview/save actions. See
[Game Preview](user-guide.md#game-preview) for the source-save workflow.

Game Preview's optional **Godot pacing** measurement needs an official stable
Godot 4.7 editor on the local Mac. Install it separately; automatic discovery
uses `GODOT_BIN`, `PATH` and the standard Mac Godot application locations.
Reading pace targets runs no project code. Measuring requires a separate local
owner confirmation because Godot executes the project's scripts and bot with
that owner's access. See [Game Preview](user-guide.md#game-preview).

## Review cloud source updates

Gear Zero Sync also offers **Merge cloud changes (review first)** for an existing
private project with a known source base. It prepares a three-way merge in a
private snapshot; resolve any conflicts and review the file list before choosing
**Apply reviewed merge**. This changes local files only. **Undo this merge** restores
the saved local files and source base while they still match the applied result;
a later successful upload ends this undo option. New local edits, stale cloud
versions or changed permissions require another review. Interrupted writes must
be recovered before another operation. Folder names that differ only by case
across versions require a consistent local rename before merging. The feature requires an updated daemon and source service, and is unavailable in Help delivery.

The bundled Game Design plugin includes **Game Assets → 2D rigs** for existing
assembled-character data files. It needs no provider account or external runtime
for data-move playback. See the
[assembled-character guide](user-guide.md#assembled-2d-character-moves).

**Move films** needs Game Design 0.9.0, the updated client and daemon, a configured
Node.js runtime, and Chrome installed on a Mac daemon. Other daemon hosts
explicitly refuse native capture until their process-tree teardown is supported. The machine owner
must explicitly approve running each capture. Provide an existing local Web
build containing `index.html` and the game's studio demo runtime; build/export it
yourself after code changes. No provider account or OAuth setup is needed. See
[named move films](user-guide.md#film-named-moves-from-a-web-build).
