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

## [0.2.18] — 2026-09-26

**Contains security hardening for device keys, key sharing and archives. Update.** 0.2.18 is the
new minimum version for the hosted relay: older desktop builds are asked to update at sign-in.

- **Device-key proof.** When the app or the `cadre` CLI registers a device key with an account, it
  now proves that it holds that key (#903). A relay can require the proof: see "Self-hosted
  relays" below.
- **Key sharing.** Stronger device-certificate checks and account-root pinning before a machine
  shares session keys (#924); see `docs/known-limitations.md`, "Account keys are trusted on first
  use". The app and the CLI pin each machine's key the first time they see it, and refuse and
  report a later change of key (#929). Who may write key grants is narrower.
- **Archives.** Archive session keys are sealed only to recovery keys the machine trusts (#904).
- **Machine sharing.** A daemon that has been connected for a while keeps refreshing who a machine
  is shared with, so revoking a share and the key pins above keep taking effect (#962). A session
  started in an over-broad folder, such as a disk root or the home folder, gets no write root
  (#935).

Features:

- desktop: a local workspace starts empty, with a start page to create a project or "Import all
  local sessions" (#948).
- desktop: sessions started in a git worktree are grouped under their repository, and a local
  project can take more folders with "Add folder…" (#933).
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
builds are then asked to update at sign-in. An older `cadre` CLI fails `cadre login` with
`key proof required`, and the fix is to update it. See `deploy/README.md`, "Device-key proof".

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
