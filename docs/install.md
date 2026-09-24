# Installing CADRE

This takes you from nothing to a live agent session you can drive, and then onto a
relay so other people can see it. You do not need to read `deploy/` — the parts of it
you need are quoted here.

> **Every command below was run on the machine this guide was written on**
> (Windows 11, Node 26.2.0, pnpm 11.5.2, Git Bash) unless it is explicitly marked
> **`[unverified]`**. Anything needing a relay you cannot reach from here is marked, so
> you know which failures are yours and which are the guide's.
>
> `<angle brackets>` are placeholders. Substitute a real value before running — in a
> shell, an unsubstituted `<…>` is a redirection and will error.

## 0. What "installing" means today

**There is no published release, so cloning and building is still the route.** What has
changed: the build now *produces* an installer, and CI builds one on every push to `main`
and attaches it to the run as an artifact (`gear-cadre-windows-unsigned`). See
[§5a](#5a-building-an-installer) for building one yourself, and the sizes it comes out at.

Four limits worth knowing before you go looking for it:

- **Windows, Apple-silicon macOS, and x86_64 Linux.** The release publishes a Windows
  `.exe`, an `aarch64` `.dmg` and an `x86_64` `.AppImage`, each built on a self-hosted
  machine. Two gaps, both missing runners rather than missing targets: **Intel macOS** and
  **aarch64 Linux** are simply not built, and `latest.json` lists no platform for either,
  so those clients are offered nothing rather than something broken. `.deb` and `.rpm` are
  built (`bundle.targets: "all"`) but not published.
- **The `.AppImage` needs glibc 2.35 or newer**, which is Ubuntu 22.04+, Debian 12+ and
  current Fedora — the same floor as the WebKitGTK line in the table further down, which is
  the point. An AppImage carries the app's libraries but not libc, so it cannot run below
  the glibc it was built against; the release leg therefore builds it inside an
  `ubuntu:22.04` container rather than natively on the runner, whose newer glibc would raise
  that floor above most of the distros in the table.
- **Unsigned.** No code signing, no notarization — deliberately, for Preview. Windows
  SmartScreen will warn; you click through it.
- **Auto-update is live.** `release.yml` produces signed installers and the `latest.json`
  feed the app polls. Since 2026-09-02 that workflow **lives in the releases repository it
  publishes to** — [gear-cadre-releases](https://github.com/AlayaGear/gear-cadre-releases) —
  because standard GitHub-hosted runners are free on a public repository. It builds from the
  private source over a read-only credential and publishes under **two** tags every time:
  `v<version>`, which is kept forever so any past build stays downloadable, and a rolling
  `latest`, which mirrors the newest. Download from the
  version tag; `latest` exists because the feed URL is compiled into clients that have
  already shipped and so can never move. A build made without `CADRE_UPDATE_FEED_URL` and
  `CADRE_UPDATE_PUBKEY` — which is every build outside that workflow, including yours —
  has its updater switched off entirely and contacts nothing.

  Two things to know once it is on, because they are not what other desktop apps do:

  - **Updating the app never touches your running sessions.** `cadred` is spawned
    detached, so it survives the app being replaced. The installer stages a new
    `cadre.exe` and leaves the old daemon running.
  - **You can opt into hands-off updates.** The first update offers "Always install at
    launch" — after that, updates apply during startup with no prompt. Not on quit: Tauri's
    installer relaunches the app after any update-driven install, so applying one as you
    quit would reopen the window you just closed. At launch that relaunch is what you want.
  - **So the app then asks you to restart the daemon, and that half is destructive.**
    Restarting it stops every running agent session, and they cannot be resumed where
    they left off — the transcripts are kept, but a resumed conversation is a fresh
    `claude`/`codex` process reloading context. The prompt states how many sessions it
    will stop before you confirm. This is why the two halves are separate rather than one
    silent restart.

  See [the design](superpowers/specs/2026-08-29-client-auto-update-design.md).

That has a consequence worth knowing before you start: **the desktop app runs the same
`cadre` binary you do.** The app does not reimplement the daemon — it spawns the binary
built from `crates/cadre-cli`, and its webview loads `@cadre/protocol` from that package's
built `dist`. So a checkout that has not run both `cargo build` and `pnpm -r build` breaks
in ways that look unrelated. See
[troubleshooting](./troubleshooting.md#a-stale-build-makes-the-app-behave-like-old-code).

## 1. Prerequisites

| Need | Version | Notes |
| --- | --- | --- |
| Node.js | **≥ 22** | Verified on 26.2.0. `engines.node` enforces the floor. |
| pnpm | **11.5.2** | Pinned by `packageManager` in `package.json`. |
| Git | any | |
| Operating system | **macOS 13+, Windows 10 1809+, or WebKitGTK 2.38+** (a fully updated Ubuntu 22.04+, Debian 12+ or current Fedora) | The desktop app's floor, not the build's. The macOS one is the only one enforced: `bundle.macOS.minimumSystemVersion` is 13.0, so **macOS 12 and earlier refuses to launch the app** ("requires macOS 13.0 or later") rather than opening a window whose WebKit cannot run it. See [supported platforms](../README.md#supported-platforms). |
| Tauri's prerequisites | per platform | **Only** for the native desktop window — a Rust toolchain plus whatever else your OS needs (on Windows, the MSVC build tools and WebView2). See <https://tauri.app/start/prerequisites/>. The CLI, the daemon and the browser-served GUI need none of it. Verified: `cargo 1.96.0` here built the release window and both Windows installers ([§5a](#5a-building-an-installer)). |

> **`crates/` is not part of this install.** The repository also holds a Cargo workspace —
> the in-progress Rust port of the daemon. `pnpm install` and `pnpm -r build` never touch it,
> nothing here builds or runs it, and the app you install is the TypeScript engine described
> below. You need a Rust toolchain for it only if you intend to work on the port itself, in
> which case see [CONTRIBUTING.md](../CONTRIBUTING.md). This is why the Node requirement
> below still applies.

A note on pnpm: older docs say Corepack provisions it. **Node 26 on this machine has no
`corepack` on PATH** (`corepack: command not found`), so do not count on that route.
Install pnpm however you like — <https://pnpm.io/installation> — as long as
`pnpm --version` prints `11.5.2`.

You also need a working agent, **signed in**, or there is nothing to drive:

- **Claude Code** — <https://docs.claude.com/en/docs/claude-code/setup>
- **Codex CLI** — <https://developers.openai.com/codex/cli/>

CADRE does not manage vendor credentials: it drives the agent as *you*, so whatever
subscription or API key you normally use has to already work in that CLI.

Neither CLI is needed to build or to run CADRE's test suite. For spawning, the two vendors
differ: **Codex needs a real `codex` executable on PATH**, while **Claude usually works
without a `claude` on PATH**, because the Claude Agent SDK ships its own binary — installing
Claude Code is still the reliable route. See
[troubleshooting](./troubleshooting.md#the-agent-cli-is-missing).

## 2. Clone and build

```sh
git clone git@github.com:AlayaGear/gear-cadre.git   # or the https:// URL
cd gear-cadre
pnpm install
pnpm -r build
```

`pnpm -r build` is not optional and is not just for contributors: packages consume each
other's built `dist`, and the desktop app resolves `@cadre/protocol` from `dist` too.

**`pnpm -r build` needs Go on PATH**, at the version `services/api/go.mod` declares.
`services/api` is the two server binaries and its build script is `go build ./...`, so a
checkout with no Go toolchain stops there and takes the recursive build down with it —
including the packages the desktop app needs.
You need it even if you never intend to run a relay. (A `prisma generate` step used to be
required here for the same reason; the TypeScript relay it belonged to is gone.)

Optional, to confirm the checkout is sound:

```sh
pnpm -r --workspace-concurrency=1 test
```

Serialise it. Unbounded, pnpm starts every package's suite at once and each spawns a
Vitest worker per core, which can kill Node's module loader *after* printing a green
summary. Making that the default is [#26](https://github.com/AlayaGear/gear-cadre/pull/26);
until it merges, pass the flag. One flake to expect on Windows:
`src/vcs/git-provider.conformance.test.ts` occasionally fails with
`EBADF: bad file descriptor, close` and passes on a re-run.

## 3. Make `cadre` easy to type

The CLI is a Rust binary and **nothing links it into your PATH** — no global install step
exists. Build it, then either type the path every time or define a wrapper. From inside the
checkout:

```sh
$ cargo build --manifest-path crates/Cargo.toml -p cadre-cli
$ CADRE_REPO=$(pwd)
$ cadre() { "$CADRE_REPO/crates/target/debug/cadre" "$@"; }
$ cadre --version
cadre 0.1.0 (protocol 0.1.0, linux native)
```

`crates/target/debug/cadre` is also the first place the desktop app looks in a checkout, so
building it once serves both. The third field names the platform the binary was built for
rather than a `node` version, because there is no Node under it; the first is the product
version, which is held equal to the desktop app's and the installer's — see
[CONTRIBUTING](../CONTRIBUTING.md#where-it-is-declared).

That `--version` line is what to quote in a bug report — it is the whole point of the
command.

The wrapper lasts for this shell only. To keep it, put the two lines in `~/.bashrc` (or
your shell's equivalent) with the checkout's real absolute path in place of `$CADRE_REPO`,
then open a new shell or `source` the file.

The rest of this guide writes `cadre`; substitute
`crates/target/debug/cadre` if you skipped the wrapper.

There is **no `--help`**. Any unrecognised command prints the full usage to stderr, so
`cadre` on its own is the help screen.

## 4. Your first session, entirely local

No relay, no account, no network. Two terminals.

```sh
# terminal 1 — the daemon, in the foreground
$ cadre up
... a JSON start banner ...
cadre daemon listening on ws://127.0.0.1:7878
```

```sh
# terminal 2
$ cadre spawn --vendor claude --permissions prompt
```

Type a message and press Enter; the transcript streams back. `--permissions prompt` asks
you `approve? [y/N]` for each tool call — `allow` and `deny` answer every prompt for you
instead.

Verified here against a real Claude session, using `--permissions deny` because the run
was scripted: the daemon streamed `· user_message`, `· init`, the model's reply, and
`· result`. Only the policy flag differs from the line above.

Two things about `spawn` that surprise people:

- **It exits when stdin closes.** `echo hi | cadre spawn ...` sends the line and quits
  before any output arrives. It is an interactive command.
- **It is not the only way in.** `cadre run claude` launches the *real* Claude CLI under a
  daemon-owned terminal and attaches yours to it, so the session is shared from its first
  byte. It needs a TTY and refuses without one:
  `error: cadre run needs an interactive terminal`. Claude only — `cadre run codex` is
  refused on purpose, with the reason.

### Running the daemon in the background instead

`cadre up` holds the terminal. The detached lifecycle is `cadre daemon`:

```sh
$ cadre daemon start
running  ws://127.0.0.1:7878  pid 91988  port 7878
  origin     started by the cli
  versions   cadred 0.1.0  protocol 0.1.0
  state dir  C:\Users\you\.cadre
  log        C:\Users\you\.cadre\logs\daemon.log
  vendors    claude, codex
  bindings   (none)

$ cadre daemon status
$ cadre daemon logs --lines 50      # add --follow to stream new lines
$ cadre daemon stop
```

(The captured run used a scratch `--port`/state dir so it would not disturb a real daemon;
the port and paths above are shown at their defaults.)

`vendors` lists the adapters this build registered — **not** the agent CLIs you have
installed. It says `claude, codex` on a machine with neither.

**Nothing supervises a daemon started this way.** If it dies it stays dead. To have it
come back at login:

```sh
$ cadre daemon enable
login auto-start enabled (scheduled task CADRE\cadre-daemon)
  ...
  restarts   Task Scheduler starts it at logon and retries a failed start, but nothing
             restarts it if it dies later — weaker than launchd or systemd
$ cadre daemon disable
```

No administrator rights needed. Read the `restarts` line — the promise genuinely differs
per platform, and `cadre daemon status` reprints it.

State lives in `~/.cadre` (`CADRE_CONFIG_DIR`, or `--state-dir`, moves it), and it holds
your signing keys, your account's root key and your provider tokens in plain files. The
daemon tightens both `~/.cadre` and the state dir on every start — `0700` on Unix, an
owner-and-`SYSTEM`-only ACL on Windows — but permissions are not encryption, and an agent
running as your user can read all of it. What is in there and what to do about it:
[state-directory.md](./state-directory.md).

## 5. The desktop app

Two ways to see the same GUI.

```sh
# browser — no Rust needed
pnpm --filter @cadre/client dev      # http://localhost:3000
```

Verified: Vite serves `http://localhost:3000/` with HTTP 200.

```sh
# native window — needs the Rust toolchain
pnpm --filter @cadre/client tauri dev
```

**`[unverified]`** for `tauri dev` specifically — nobody has run the dev window from this
guide. The *release* window was built, installed and launched here, though, so the Rust
toolchain row above is no longer a guess: see [§5a](#5a-building-an-installer).

Point it at your daemon under **Settings → Connection → Daemon URL** (default
`ws://127.0.0.1:7878`). **Settings → About** shows the app version.

The two builds are not equivalent in one respect: the **Local daemon** block in
Settings → Connection — start, stop, restart, log tail — exists **only in the native
app**. The web build sets its local-daemon platform hook to `null`, so the block renders
nothing and you manage the daemon from a terminal instead.

The bar across the top shows the connection state, the daemon URL, and — once connected —
a transport chip reading **Direct**, **Relay** or **P2P**. That chip is the only place
CADRE tells you which data path you are on; the CLI does not report it.

## 5a. Building an installer

Only if you want the packaged app rather than a checkout. Needs the Rust toolchain row
from §1.

```sh
pnpm --filter @cadre/client tauri build
```

That builds the web bundle, builds and packs the `cadre` sidecar
(`beforeBuildCommand` → `build:sidecar`) and produces both Windows targets under
`packages/client/src-tauri/target/release/bundle/`:

| artifact | size |
| --- | --- |
| `nsis/Gear Cadre_0.1.0_x64-setup.exe` | 11.02 MiB |
| `msi/Gear Cadre_0.1.0_x64_en-US.msi` | 13.81 MiB |
| installed, at `%LOCALAPPDATA%\Gear Cadre` | 33.62 MiB |

**Those numbers are stale and are kept only as an upper bound.** They were measured on this
machine (Windows 11, Rust 1.96.0) when the installer still carried the Node engine payload
(`bundle.resources`, ~16 MiB installed) alongside the sidecar. That payload is gone, so a
build from this tree is smaller by roughly that much; nobody has re-measured it here. `pnpm --filter @cadre/client bundle:size`
re-prints the breakdown; the full one, and what it revised about CADRE's distribution
choices, is in
[the distribution spec §7.2](./superpowers/specs/2026-08-08-runtime-transport-distribution-decisions.md).

Two things that will bite:

- **The first build downloads the WiX and NSIS toolchains from `github.com`** and caches
  them in `%LOCALAPPDATA%\tauri`. On a network that cannot reach `github.com` this fails
  with a bare `failed to bundle project: timeout: global`, several minutes after the Rust
  build succeeded.
- **Node is not bundled** — by design ([spec §4.1](./superpowers/specs/2026-08-08-runtime-transport-distribution-decisions.md)).
  The installed app resolves a Node ≥ 22 on the machine and refuses, with a named reason,
  if it cannot find one. So §1's Node row applies to the installed app too.

Install the NSIS build silently with `/S` (it installs per-user, no elevation), then run
`Gear Cadre` from the Start menu. To check a packaged build yourself:

```sh
pnpm --filter @cadre/client test:packaged
```

That launches the *installed* app, attaches to its webview, and asserts the things that
break only once packaged: the engine resolving and running from `engine/cadre.js`, a session
opening against a daemon, the Content-Security-Policy Tauri serves as a header, and
codicons, webfonts, web workers and `onig.wasm` all loading over `tauri://`. Windows only.

## 6. Joining a relay

Everything above is one machine talking to itself. A relay is what lets other people see
your sessions and lets you see theirs.

There are two enrolments, you need both, and they go in this order:

| | Command | What it enrols | Where it writes |
| --- | --- | --- | --- |
| **1. Human** | `cadre login <relay-url>` | you, so you can list and attach to machines | `~/.cadre/user.json` |
| **2. Machine** | `cadre login <relay-url> --key <auth-key>` | this box, so its daemon can be reached | `~/.cadre/bindings/<id>.json` |

The order is enforced, not advisory. Redeeming the auth key is what makes *you* a member of
its workspace, so a machine enrolled before anyone signs in joins a workspace its owner
cannot see — and the key is single-use by default, so there is no second try. `cadre login
--key` refuses in that state rather than spending the key; `--machine-only` is how you say a
headless box is meant to be enrolled with nobody on it.

> Those two are the whole list. **`cadre login <relay-url> <code>` is retired** — user
> invite codes went with the `/enroll/user` route — and so is **`cadre pair`**. Both verbs
> are still recognised, and both print the working command instead of dialling a relay
> that would only refuse them.

### 6a. Sign in as a human

**First, have an account on that relay.** Registration is self-serve: the relay's
`/register` page, or `POST /auth/register` (§7 shows the request). Signing in below
authorises an existing account; it does not create one.

```sh
cadre login https://relay.example.com
```

This opens a browser at the relay's `/device` page, where you approve a short code; the
CLI polls until you do and writes `~/.cadre/user.json`. The desktop app has the same flow
under **Sign in to CADRE** (enter the relay URL, press Sign in).

**`[unverified]`** — the relay reachable from here serves the API only, so its `/device`
page 404s and the flow cannot be completed. What *was* verified is that
`POST /auth/device/start` answers with a `verificationUrl` pointing at
`<WEB_BASE_URL>/device?user_code=…`. Two ways that goes wrong, both real:

- **A relay deployed without its browser bundle 404s that page.** The production image
  builds it; the `deploy/docker-compose.dev.yml` stack deliberately does not.
- **A relay with `WEB_BASE_URL` unset builds the URL as `http://localhost:<port>`,** so
  your browser opens *your own* machine instead of the relay. Operators must set it.

Until you are signed in as a human, every cross-machine command refuses:

```sh
$ cadre ps
error: not logged in - run `cadre login <relay-url>` first
```

### 6b. Enrol this machine

Ask whoever runs your relay for a **workspace auth key** (§7 tells them how to mint one).
Then, with 6a already done:

```sh
$ cadre login https://relay.example.com --key <auth-key> --name my-desktop
paired as machine 612760a2-3a25-46fc-9976-7438bb8400f5 in workspace 96a0606f-73d5-42a9-89fa-110ff796fff8; config written to ...\bindings\88e2cb68e654.json
you are a member of workspace 96a0606f-73d5-42a9-89fa-110ff796fff8 as member; `cadre ps` should now show this machine
```

Verified against a relay on `127.0.0.1`, driven through the same `main()` the `cadre` binary
calls. `--name` defaults to your hostname. The second line is the membership half: without it
— after `--machine-only`, or on a relay you are not signed in to — the machine joins and you
do not. And it is not a claim about a future state; `cadre ps` answers straight away:

```sh
$ cadre ps
my-desktop  612760a2-3a25-46fc-9976-7438bb8400f5  offline
```

(`offline` because the daemon has not been restarted onto the new binding yet — that is the
next step.)

Run it without signing in first and it refuses, keeping the key spendable:

```
$ cadre login https://relay.example.com --key <auth-key>
error: no human is signed in on this machine, so enrolling would add the machine to the workspace and not you
  sign in first:  cadre login https://relay.example.com
  then re-run this command - the key has not been spent
  enrolling a headless machine nobody signs in on? add --machine-only
```

Confirm, then restart the daemon so it picks the binding up:

```sh
$ cadre bindings
7d701e0c975e  http://127.0.0.1:8787  cmsromksu0001qz6t...  cmsromrv60005qz6t...

$ cadre daemon restart
running  ws://127.0.0.1:7878  pid 90012  port 7878
  ...
  bindings   cmsromrv60005qz6t38qu4qvz@http://127.0.0.1:8787
```

A `bindings` line naming your relay means the daemon is dialling out to it. It does **not**
mean the relay answered — see
[troubleshooting](./troubleshooting.md#the-relay-is-unreachable).

To undo an enrolment, delete `bindings/<bindingId>.json` under the CADRE config directory — that
is `~/.cadre` unless `CADRE_CONFIG_DIR` says otherwise, and the id is the first column above — then
`cadre daemon restart`. A machine enrolled before multi-binding support has a single `relay.json`
there instead, and `cadre bindings` lists nothing for it while saying so; delete that file.

`cadre logout [relay-url]` signs an *account* out, which is a different operation from undoing an
enrolment and deliberately does not do it. It revokes the account's refresh token and stops the
machine acting as that identity; it keeps the device keypair (archive grants are sealed to it, so
discarding it would make that account's archives unreadable), this machine's relay binding, and
every running session. Deleting a binding, as above, is what undoes an enrolment.

The TypeScript CLI's `logout` was not ported and was recorded here as impossible to port, because
it *removed bindings* and would have removed nothing in exactly the legacy `relay.json` case above.
The verb described here keeps bindings by design, so that objection does not apply to it.

### 6c. Work across machines

**`[unverified]`** — these need a completed human sign-in, which 6a could not finish here.
The surface, from the CLI's own usage text:

```sh
cadre ps                                  # every machine you can reach, and its sessions
cadre attach <sessionId>                  # join a session already running elsewhere
cadre spawn --vendor claude --machine <machineId>
cadre users                               # who else is on this relay
cadre share <machineId> <userId> [--role collaborator|observer]
```

`--relay-only` on `spawn`/`attach` keeps frames on the relay instead of opening a
peer-to-peer channel — slower, but your IP is never offered to the other peer.

## 7. For whoever runs the relay

Self-hosting is `deploy/`, and the commands run **from that directory**:

```sh
cd deploy
cp .env.example .env      # then fill in real values
docker compose up -d --build
```

The stack terminates TLS: `caddy` is the only service with a published port, and it splits
the path space across the two Go services — `cadre-api` for `/auth/*` and the org model,
`cadre-relay` for `/machines/*`, `/relay/v1` and `/archives/*` — so everything lands on
`https://<CADRE_RELAY_DOMAIN>` rather than a plaintext port. That needs a DNS
name resolving to the host and inbound `:80` and `:443` — `:80` included, because it
carries the ACME challenge. Postgres is published on `127.0.0.1:15433`; migrations run at
boot. **`[unverified]`** — a relay was already running here, so the stack was not brought
up from scratch for this guide, and no certificate has been issued by a public CA from
this configuration. `deploy/README.md` is the reference, including generating the admin
keypair, testing TLS without a domain, TURN setup, and which service serves which path.

Two settings the install path depends on: **`WEB_BASE_URL`** must be the deployment's
public `https://` URL and name the same host as `CADRE_RELAY_DOMAIN` (the device-login page
is built from it), and **`CADRE_API_SIGNING_KEY`** must be 32 base64 bytes
(`openssl rand -base64 32`) — it is the Ed25519 key every token is signed with and there
is no fallback. The `/device` page itself is the `web` container; it is in the compose file
by default, and a stack brought up without it answers 404 there while everything else works.

The template ships **`CADRE_API_DEPLOYMENT=public`**, so `cadre-api` also refuses to start
until registration is guarded: **`ALTCHA_HMAC_KEY`** (`openssl rand -hex 32`), and email
verification over real SMTP (**`SMTP_URL`**, **`EMAIL_FROM`**; the template already sets
`CADRE_API_REQUIRE_EMAIL_VERIFICATION=true` and `EMAIL_TRANSPORT=smtp`). A relay strangers
cannot reach can set `private` instead; `deploy/README.md`, "A public deployment", has both.

Adding a person is self-serve: they register at the relay's `/register` page (or
`POST /auth/register`), follow the verification link they are mailed (on a public
deployment), and sign in with 6a.

Adding a *machine* needs a workspace auth key, and you mint one with `cadre invite`. Sign
in as a human first (6a) — that is what gives the CLI the identity it mints with — then,
once per workspace, make one:

```sh
$ cadre workspaces create Dev
created workspace Dev (c70617e5-8236-4e8a-babc-834f643c5575); you are its owner
mint an enrollment key for it with: cadre invite --workspace c70617e5-8236-4e8a-babc-834f643c5575
```

Then, once per machine:

```sh
$ cadre invite --name bob-laptop
minted an enrollment key for workspace Dev (c70617e5-8236-4e8a-babc-834f643c5575)
  role member   single use   expires 2026-08-13T22:33:59.018Z
run these on the machine being enrolled - the relay keeps only a hash, so this is the only time the key is shown:
  cadre login http://127.0.0.1:8799
  cadre login http://127.0.0.1:8799 --key cZqAoU3JlsPt0qC2kOqs90z5UoatWvxGvThQW8enDnk --name <machine-name>
treat it like a password. If it reaches the wrong person: cadre invite revoke 36bcc125-5a16-4fc6-ac0f-c7bf16c54ded
  (that stops further enrolments; a machine already enrolled with it stays enrolled)
```

Hand the two indented lines to the teammate; they are steps 6a and 6b with the key already
in the second. The order is not decoration — redeeming the key is what makes them a member
of the workspace, and `cadre login --key` refuses to spend it before they have signed in. If
you manage more than one workspace, name which with `--workspace <id|name>` — `cadre invite`
refuses to guess, because the workspace is the credential's scope.

**What that credential is, and is not.** It is a bearer secret: whoever holds it can enrol
a machine into that workspace, at that role, until it is used or expires. So:

| | |
| --- | --- |
| **Single-use by default** | `--uses <n>` raises it. The CLI refuses `--uses 0` — the relay's spelling of *unlimited* — because a credential with no use bound is a standing secret, and this one travels over chat. |
| **Expires by default in an hour** | `--ttl 30m`, `2h`, `7d`, or seconds. The relay refuses anything over **30 days** whatever the caller asks for, and clamps its own configured default to the same bound. |
| **Scoped** | To one workspace and one role (`--role admin\|member\|viewer`, default `member`). `owner` is refused **by the relay**, not just by the CLI. |
| **Revocable** | `cadre invite revoke <keyId>` stops any further enrolment at once, including with a key already handed out. `cadre invite list` shows every key in the workspace, its state (live / spent / expired / revoked), who minted it and when. |
| **Not recoverable** | The relay stores only the key's SHA-256 and the minting CLI writes it to no file. Lose it between here and the recipient and you mint another. |

**Redeeming it also adds the teammate to the workspace,** at the key's role, and makes the
machine theirs — that is the whole reason the sign-in line comes first. Three bounds keep
that from being a way to change anyone's role: the role can never be `owner`, an existing
role is never rewritten in either direction (that is
`PATCH /workspaces/<id>/members/<userId>`, and only that), and a request carrying a bad
bearer token is refused rather than quietly enrolling the machine and nobody else.

Three things the key is **not**, all worth knowing before you paste one into chat: revoking a
key that was already redeemed does not un-enrol the machine (and the relay has no way to
remove a machine); a leaked key now buys the finder a workspace *membership*, not just a
machine; and `cadre login --key` puts the key in the recipient's shell history. A short
`--ttl` is what bounds all three. `deploy/README.md` has the longer version, including why
a relay you hand keys out for needs TLS.

The four `curl`s this replaces are gone from the docs; `POST /workspaces/<id>/auth-keys` is
still there for scripts, and `cadre invite --json` prints that route's `{ authKey, info }`
plus an `enrollCommand` string.

## Known rough edges

| Symptom | Status |
| --- | --- |
| Installers build ([§5a](#5a-building-an-installer)) but none is published, none is signed, and only Windows has ever been built | [#8](https://github.com/AlayaGear/gear-cadre/issues/8) |
| `pnpm test` is not serialised by default | [#26](https://github.com/AlayaGear/gear-cadre/pull/26) |

When something breaks, start at [troubleshooting.md](./troubleshooting.md). When you are done with
it and want it gone, [uninstall.md](./uninstall.md) covers the daemon, the login auto-start entry,
`~/.cadre` and what stays on the relay.
