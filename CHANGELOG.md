# Changelog

What changed in each published build of the Gear Cadre desktop app and the `cadre` CLI it
bundles. Installers live in
[gear-cadre-releases](https://github.com/AlayaGear/gear-cadre-releases/releases); each version
here has a matching `v<version>` tag in this repository at the commit it was built from.
[docs/releasing.md](docs/releasing.md) says how a release is cut and how this file is kept.

Versions are numeric only (`MAJOR.MINOR.PATCH`). The Windows MSI cannot carry a pre-release
suffix such as `-alpha.1`, so **the `0.3.x` line is the public alpha**; `0.2.x` was the internal
preview. See [CONTRIBUTING.md](CONTRIBUTING.md#what-the-version-may-look-like).

Every build is **unsigned by Apple and Microsoft** until code signing lands after the alpha. Install
by following the Gatekeeper / SmartScreen steps in [docs/install.md](docs/install.md).

## [Unreleased] — 0.3.0, the first public alpha

### Highlights

_Written by hand when 0.3.0 is cut._

### Breaking

- The local daemon socket requires its token by default (from 0.2.16). A client that dials
  `ws://127.0.0.1:<port>` without the token from `daemon.lock` is refused. `ws://localhost` and
  `ws://[::1]` are not handed the token; use `127.0.0.1`.
- Relays report `minClientVersion` 0.2.18. A relay rebuilt from this tree refuses sign-in from
  any desktop build below it, including builds made from source before the in-tree version moved
  to 0.2.18. Operators of self-hosted relays should update their users first.

### Known issues

_Written by hand when 0.3.0 is cut._

## [0.2.22] — 2026-10-15

Fixes for typing into conversations the app found on disk, and for an engine that would not stop.
No new minimum version.

Fixed:

- **Typing into a mirrored conversation showed nothing.** After you typed into a Claude or Codex
  session the app was only mirroring, neither your message nor the reply appeared, though the
  agent had run the turn. They now appear (#1281).
- **A conversation whose folder was deleted could not be continued**, most often one that ran in
  a git worktree that has since been removed. It now resumes in the nearest folder that remains
  (for a removed worktree, its repository), and the chat says where it now runs. Where no
  suitable folder remains, the error names the missing folder instead of a bare "No such file or
  directory" (#1283, #1286).
- **Quitting the app could leave the engine running** whenever a Claude or Codex chat was live:
  it logged "shutting down" and never exited, leaving its lock file behind. It now stops in about
  a second (#1284, #1286).
- Your own messages are labelled **You** rather than a generated `gui-xxxxxx` name (#1285).
- Models are grouped by what the vendor's CLI says they run, each alias shows what it runs, and
  the effort pill sits to the right of the model, in the chat only (#1271, #1272, #1277).

Changed:

- **Remote workspaces are an experiment, off by default.** Joining a server, workspaces, relay
  accounts and machine sharing are hidden in the desktop app until you switch on
  **Settings › Experiments › Remote workspaces**. Nothing signs you out; the browser build is
  unaffected (#1276).
- The model menu is taken entirely from each vendor's CLI, one row per model with its 1M-context
  switch in the menu; **Default** is named on the effort pill and every level is described (#1274,
  #1278, #1280).
- A finished group of tool calls collapses (#1279). A CLI update lists the processes it will close
  as rows and shows its live output on one line per process.

## [0.2.19] — 2026-09-30

**Contains a security fix for remote commands. Update every machine that runs Gear Cadre or the
`cadre` CLI**, not only the one you use the app on: the fix is in the machine's daemon. There is no
new minimum version, so 0.2.18 still signs in to the hosted relay.

Security:

- **Remote commands.** A machine now checks a command that arrives over a relay against the
  sender identity the relay stamps on it, and does not serve a command without that stamp. The
  hosted relay stamps every command, and so does any relay built from 0.2.18 source or later. If a
  relay does not, `cadre daemon status` says so.

Chat:

- Tool calls are grouped into rows whose output wraps instead of overflowing, with the latest
  thinking in the group's header, for Claude and Codex. Codex rows show exit codes and durations.
- Diffs: an edit call draws its diff inline, each turn that edited files ends with an "Edited N
  files" card, and the right panel has a Review tab for any turn or the whole session.
- Images in chat, with a lightbox and a right-panel view.
- Branch a chat into a new one from any message, choosing the machine, provider (Claude or
  Codex), model and folder. A branch shows where it came from. Answers gain a Copy action.
- Subagents: open one in a panel, stop it or send it to the background from its own tab, and see
  a turn's subagents in a list. Stop says which agents it could not reach. Subagent progress
  summaries can be turned on per machine by its owner; each is a model call about every 30 seconds
  per running subagent.
- A session Summary card holds the plan and the agents. It replaces the agent board and the
  running strip above the composer.
- Inline code gets a subtle chip, and fenced code blocks get a visible surface that scrolls inside
  itself and can be reached with the keyboard.

Features:

- Prompt enhancement: a button in the composer (Cmd/Ctrl+Shift+E) rewrites the draft on the chat's
  machine and puts it back for review. It is never sent on its own. The button appears once the
  machine's owner turns it on and picks a provider under Machine settings > Prompt enhancement;
  observers never see it.
- Sessions started by scripts and agents (`claude -p`, the Agent SDK, `codex exec`) are hidden by
  default. A Settings switch and an "N hidden" line at the foot of the list bring them back. The
  hover on a session shows what started it and when.
- Close an open chat back to the start page with Cmd/Ctrl+W, or the chat's close button where its
  tab is hidden. The chat keeps running in the sidebar. On macOS, closing the window moves to
  Cmd+Shift+W.
- Plugins are packages: the Plugin Store can add one from a file or a URL, shows where each plugin
  came from, and says what failed to load. The `cadre` CLI can pack, install and list plugin
  packages.
- The About box links to the alpha's known issues.
- Workspace settings show the workspace's trust mode, once the relay reports one.

Fixes:

- Every app icon, including the macOS Dock icon, is the blue Gear mark on white, drawn on Apple's
  icon grid on macOS.
- Very long session titles are clamped in the hover, and a long title no longer floods the tab
  strip.
- A queued message interrupting a turn, or changing the model mid-session, no longer stops a Claude
  session's background agents.
- Codex sessions started from the app show their thinking, as mirrored ones already did.
- Codex subagent events no longer leak into the parent session.
- A session name being edited is no longer replaced, and its caret moved, by a rename arriving
  mid-edit.

Known limitations:

- Undo for file edits is not available yet: review a turn's diff, then revert with your own tools.
- On the hosted relay, the About box's known-issues link opens the relay's sign-in page until the
  relay is updated. The trust mode is not shown there yet either.
- Every build is unsigned by Apple and Microsoft: follow the Gatekeeper / SmartScreen steps in the
  source repository's `docs/install.md`.

Relay-side changes are in the source too, and apply to a relay only once it is rebuilt from this
release's source and redeployed. They include a plugin registry that a mapped GitHub Actions
workflow can publish to (with a new public-endpoint setting for its bucket), a trust mode on every
workspace (`trusted` for now), the known-issues page, and **the bundled object store changing from
MinIO to Garage**. An existing self-hosted relay has to move its object data before it is rebuilt
from this source, and MinIO-era backups are refused by the new restore. The steps are under
"Migrating from MinIO to Garage" in the source repository's `deploy/README.md` at commit `f1eb0ee2`
(#1023); later revisions of that file no longer carry them.

## [0.2.18] — 2026-09-26

**Contains security hardening for device keys, key sharing and archives. Update.** 0.2.18 is the new
minimum version for the hosted relay: older desktop builds are asked to update at sign-in.

- **Device-key proof.** When the app or the `cadre` CLI registers a device key with an account, it
  now proves that it holds that key. A relay can require the proof: see "Self-hosted relays" below.
- **Key sharing.** Stronger device-certificate checks and account-root pinning before a machine
  shares session keys; see `docs/known-limitations.md`, "Account keys are trusted on first use". The
  app and the CLI pin each machine's key the first time they see it, and refuse and report a later
  change of key. Who may write key grants is narrower.
- **Archives.** Archive session keys are sealed only to recovery keys the machine trusts.
- **Machine sharing.** A daemon that has been connected for a while keeps refreshing who a machine
  is shared with, so revoking a share and the key pins above keep taking effect. A session started
  in an over-broad folder, such as a disk root or the home folder, gets no write root.

Features:

- desktop: a local workspace starts empty, with a start page to create a project or "Import all
  local sessions".
- desktop: sessions started in a git worktree are grouped under their repository, and a local
  project can take more folders with "Add folder…".
- desktop: a consistency pass across the UI: better focus rings and target sizes, long text that
  wraps instead of overflowing, dialogs and popovers that stay on screen, settings that read and
  behave alike, and progress and failures announced to screen readers.

Relay-side changes are in the source too, and apply to a relay once it is rebuilt from this
release's source and redeployed. They include stateless sign-in challenges, reclaiming an address
from an unconfirmed sign-up, and a public mode that runs without email verification when no mail
server is configured.

**Self-hosted relays.** The `v0.2.18` source still reports `minClientVersion` 0.2.17: the floor
moved to 0.2.18 on `main` right after this release. Once your relay is rebuilt from a tree whose
`GET /version` reports 0.2.18, and your users are on 0.2.18, you can set
`CADRE_API_REQUIRE_KEY_PROOF=true` to refuse device keys registered without proof. Older desktop
builds are then asked to update at sign-in. An older `cadre` CLI fails `cadre login` with `key proof
required`, and the fix is to update it. See `deploy/README.md`, "Device-key proof".

## [0.2.17] — 2026-09-25

**Contains security fixes for machine sharing and the local daemon socket. Update**, especially if
you share a machine with other people.

- **Machine sharing.** The daemon now enforces each person's share role on everything that arrives
  over the relay: who may start and resume agents, which launch settings are the owner's alone, and
  which folders people you share with may browse. Share collaborator only with people you would
  let run commands on the machine.
- **Local daemon socket.** Session traffic is sent only to connections that have authenticated,
  and the socket enforces an authentication deadline and bounds what it buffers.
- **Projects.** Adding the root of a disk, the home folder or a top-level system folder as a
  project is refused.

Relay-side security fixes are in the source too: revoking a device now revokes its tokens and
disconnects it, and the relay tightens how it routes session traffic. They apply to a relay once
it is rebuilt from this release's source and redeployed.

Also in this build:

- cli: `cadre uninstall`, offered by the Windows uninstaller too; `cadre spawn` ends when the
  daemon closes its socket.
- desktop: copy diagnostics from Settings and the error boundary; delete your account from the app;
  failures that only reached the console are shown; unfinished surfaces are hidden for the alpha.
- security: export the recovery key; older account backups are pruned; state-directory hardening
  is bounded and the kit file is saved owner-only.
- adapter: a version probe the OS refuses as "text file busy" is retried.

## [0.2.16] — 2026-09-25

**Contains a security fix for the local daemon socket. Update.** The daemon now refuses
connections that do not present its local token, and refuses WebSocket upgrades from browser
origins it does not recognise. The desktop app, the `cadre` CLI and the Godot bridge present the
token automatically.

If you cannot update yet and drive the daemon **only from the `cadre` CLI**, start it with
`CADRE_REQUIRE_TOKEN=1`: older CLIs already present the token. The desktop app before 0.2.16
cannot present it and would be locked out of its own daemon, so for desktop users the mitigation
is to update.

`CADRE_REQUIRE_TOKEN=0` now turns the token requirement **off**. That is an escape hatch for
clients that cannot read `daemon.lock`. It is logged on every start, and it makes the socket
reachable again by any other local user on the machine.

Also in this build:

- relay: the request rate limiter is shared across replicas via Redis.
- cli: a crash prints a report instead of a bare panic.
- desktop: choose how each provider's executable is found; chat UI polish; custom game covers in
  Gear Zero Sync.
- web: browser sign-up solves the relay's ALTCHA challenge.
- cadred: `~/.cadre` hygiene for new installs; full-size custom cover uploads.

## The 0.2.x internal preview (0.2.1 – 0.2.15)

The 0.2 line began on 2026-09-02, when `release.yml` moved to the public releases repository and
the version restarted above the 0.1.x nightlies. Its release notes were a one-line
"unsigned build" notice, so this summary is reconstructed from the commits between each build's
source commit. Each version's source commit is tagged here.

| version | date | source | highlights |
| --- | --- | --- | --- |
| 0.2.15 | 2026-09-18 | `74fec1fe` | Gear Zero asset library and simpler upload/download; projects grouped by machine with sibling worktrees folded in; chats drawn in batches and archivable; Godot Play directory picker |
| 0.2.13 | 2026-09-10 | `83564572` | a provider is proven to work before it is offered |
| 0.2.12 | 2026-09-09 | `44599206` | pin sessions; refresh an MCP server; models harvested from the provider; source sync respects `.gitignore` |
| 0.2.11 | 2026-09-09 | `48ec856a` | new-machine approval by comparing a code, device keys certified by the account root; Gear Zero Sync plugin; scene-asset browser; plugin scope chain; `/` menu in drafts |
| 0.2.10 | 2026-09-05 | `38bd6c30` | a card for the agent's question; pixel studio and 3D previewer plugins |
| 0.2.9 | 2026-09-05 | `a6e8ee35` | download-site mirror fix |
| 0.2.8 | 2026-09-04 | `399cd44e` | `/` command menu and vendor slash commands; approvals picker; plugins on remote machines; plugin store; Node runtime management |
| 0.2.7 | 2026-09-02 | `329d8ff0` | download page without the mirror |
| 0.2.1 – 0.2.5 | 2026-09-02 | `403ec078` | first builds from the public releases repository (identical source, pipeline shake-out) |

0.2.6 and 0.2.14 were never published: their release runs were cancelled.
