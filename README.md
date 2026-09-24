# CADRE

**CADRE · Agents · Daemons · Remote Engineers** — a multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.

Think "Claude Desktop for distributed teams": view and steer agent sessions running on any connected machine, with multiple humans collaborating live, over a peer-to-peer data path.

> **Status: Phases 0 through 5 are built and tested end-to-end** — the relay (0a core, 0b E2E forwarding, 0c relay-wide presence), the engine (1a) and desktop GUI (1b), the read-only mirror + take-over (2), multi-human collaboration, which shipped as 3R machine sharing over the relay (3), the WebRTC P2P transport with the socket floor retained (4), and multi-machine fan-out (5). Phase 6 — hardening / SaaS prep — is the only one left. See [DESIGN.md §11](./DESIGN.md#11-phased-build-plan).
>
> This is a **preview**: there is no installer yet ([#8](https://github.com/AlayaGear/gear-cadre/issues/8)), so you build from source. Start at **[docs/install.md](./docs/install.md)**, and keep **[docs/troubleshooting.md](./docs/troubleshooting.md)** open.

## What it does

- **Multi-agent** — many Claude Code / Codex sessions run in parallel.
- **Multi-machine** — sessions run across different machines (your desktop, a teammate's box, a VM), all visible from one client.
- **Multi-human** — multiple people view the same live session and send messages to it, with presence and attribution.
- **Remote view + send** — list sessions on other machines, open a live transcript, and inject messages.

## Architecture at a glance

Three tiers. The relay handles auth, discovery and signaling. Session data prefers a peer-to-peer WebRTC data channel (Phase 4); when NAT or policy blocks one, the relay forwards the same frames as a reliability floor — but only as `relay.frame` ciphertext envelopes it cannot read, on either path.

```
  Remote Engineers (CLI + desktop clients)
        │  auth · presence · discovery · signaling (ciphertext only)
   ┌────▼──────────────────────┐
   │ cadre-api  +  cadre-relay │  control plane — never sees session payloads
   └────┬──────────────────────┘
        │  P2P data path (WebRTC or encrypted overlay, E2E)
   ┌────▼──────────────────────────┐
   │ cadred (per machine)            │  daemons
   │   └ Adapter → Claude Agent SDK  │
   │              Codex app-server   │  = agents
   └─────────────────────────────────┘
```

| Component | Role |
| --- | --- |
| **cadred** | Per-machine daemon: registers the machine, spawns/supervises agent sessions, mirrors human-started ones, enforces permission prompts. |
| **Adapter** | Speaks the Claude Agent SDK and Codex app-server protocols natively (no CLI wrapping), normalizing both into one vendor-agnostic event schema. |
| **cadre-api** | Identity and the org model: accounts, tokens, devices, recovery, workspaces, projects, members, auth keys, machine enrolment. Go. |
| **cadre-relay** | Deliberately "dumb" control plane: registry, presence, handshake brokering, TURN coordination, archive control. Stores only ciphertext + routing metadata. Go. |
| **cadre** (CLI) | Thin first front-end and permanent control surface — daemon lifecycle, relay enrolment, spawn/attach/run, sharing. [Full surface below](#the-cli). |
| **Desktop client** | React + TypeScript in Tauri 2: machine/session lists, live transcripts, send, approve. |
| **@cadre/protocol** | The wire schema, authored in Zod — one source of truth across daemon, relay, and client, with the Go and Rust types generated from it. |

See [DESIGN.md](./DESIGN.md) for the full architecture, prior-art analysis, transport options, security model, and phased build plan.

## Tech stack

Three languages, each with a clear job:

- **Rust for the machine side** — the daemon (`crates/`), with the CLI port underway on a branch. The Tauri 2 shell is Rust too, in `packages/client/src-tauri`, outside that workspace.
- **Go for the server side** — the two service binaries in `services/api`, on Postgres and Redis, with goose for migrations.
- **TypeScript for the front end** — React in the Tauri webview and the browser sign-in surface.

**Zod is the schema source of truth.** `packages/protocol` authors the wire schema in Zod;
the Go and Rust types are generated from the JSON Schema it emits, so all three languages
agree by construction rather than by review. See [DESIGN.md §12](./DESIGN.md).

> **Migration status.** The Go server side is done — the TypeScript relay was deleted on
> 2026-08-16. The Rust side is **in progress**: `crates/` is a fifteen-crate workspace
> (~113k lines, tested in CI) that is not yet packaged, so the daemon and CLI you install
> today are still the TypeScript ones in `packages/`. Everything under "Getting started"
> describes what actually ships. Tracking: the Rust daemon port is explicitly out of scope
> for Preview.

Three TypeScript packages outlive the port by design, because the client also runs in a
plain browser where no Rust process exists in the page: `@cadre/protocol` (the Zod schema),
`@cadre/transport` (the client half of the wire) and `@cadre/crypto` (E2E crypto in the
webview). They are frontend support libraries, not daemon leftovers — deleting them would
break browser mode.

## Supported platforms

| Surface | Floor | Why this one |
| --- | --- | --- |
| macOS desktop | **macOS 13 Ventura** | The Tauri webview *is* the system WebKit, and Ventura is the oldest release whose **shipped** Safari (16.1) can execute the bundle without the user updating anything. |
| Windows desktop | **Windows 10 1809** | WebView2 is evergreen on Windows 10+, so the engine is not the constraint; 1809 is the oldest build Microsoft still services (via LTSC 2019). Below Windows 10, WebView2 is frozen at 109 — under the Chrome floor anyway. |
| Linux desktop | **WebKitGTK 2.38+** — a fully updated Ubuntu 22.04+, Debian 12+ or current Fedora | Tauri 2 links `webkit2gtk-4.1` (WebKitGTK 2.32+), which rules out Debian 11 and Ubuntu 20.04; 2.38 is the WebKitGTK contemporaneous with Safari 16. Ubuntu 22.04 *shipped* 2.36 and reaches 2.38+ only via updates. |
| Browser / web build | **Safari 16, Chrome 110, Edge 110, Firefox 110** | The floor `build.target` transpiles **syntax** to — not a measurement of the app running there. Only Safari is coupled to an OS floor; the other three update themselves everywhere, so 110 (Feb 2023) is set a few months past Safari 16.1 (Oct 2022) rather than alongside it. |

**This cuts off macOS 12 Monterey and earlier.** Safari 16 *was* offered to Monterey and Big
Sur as an update, so some macOS 12 machines have a webview new enough — but an un-updated one
does not, and a bundle can only declare a floor in terms of the OS version. Failing loudly is
the point: `minimumSystemVersion` becomes `LSMinimumSystemVersion`, so macOS refuses to launch
the app with "requires macOS 13.0 or later" instead of opening a blank window. (The `.dmg` is a
disk image and does not itself gate — the `.app` can be copied off it and then will not start.)

The decision, and the full WebKit-vs-macOS argument behind it, lives in
[`packages/client/src/platform/supported.ts`](./packages/client/src/platform/supported.ts) —
`vite.config.ts` imports the build target from there and `src-tauri/tauri.conf.json` carries
the macOS floor, with `supported.test.ts` holding the two consistent. Nobody here has a macOS
13 machine, so "runs on Ventura" is reasoned from the WebKit version rather than measured.

## Packages

Two workspaces. A pnpm monorepo — seven TypeScript packages in `packages/*` plus the Go
module in `services/*`, all built and in use today — and a Cargo workspace in `crates/*`
holding the in-progress Rust port. Nothing is published to a registry; see
[install](./docs/install.md).

The top-level directory names the language of the thing that ships from it: `services/` is
Go, `crates/` is Rust, `packages/` is TypeScript. Two deliberate exceptions live inside
`packages/`, and both are subordinate to a TypeScript package rather than shipping on their
own — `packages/protocol/go`, a Go module holding the conformance runner for the emitted
JSON Schema artifacts, and `packages/client/src-tauri`, the Rust Tauri shell. `services/api`
still carries a `package.json`, so `pnpm build`, `pnpm test` and `pnpm typecheck` reach the
Go module; that is the one place the pnpm workspace crosses the language line, and it is
deliberate.

The server side is Go: `services/api` holds both service binaries and is the only Go module
that produces one. A `cadre-relay` written in TypeScript existed until 2026-08-16 and is gone — the
[migration spec](./docs/superpowers/specs/2026-08-16-delete-the-typescript-relay.md) is the
record of what moved and what was lost with it.

The machine side is Rust. `crates/` holds the daemon and the CLI, the desktop app runs the
`cadre` binary as a bundled sidecar, and the TypeScript `packages/cli` and `packages/daemon`
they were ported from have both been deleted. What is left under `packages/` is the front end,
the shared schema, and the two libraries the webview still imports.

| Package | Purpose |
| --- | --- |
| `@cadre/protocol` | **The schema source of truth.** Vendor-agnostic wire schema authored as Zod schemas + inferred types, for commands (spawn, input, permission decision, session list/attach) and events (session event, list result, lifecycle) (DESIGN.md §8). Emits a JSON Schema artifact from which the Go and Rust types are generated. Survives the Rust port. |
| `@cadre/adapter` | **Now only the normalizers a browser runs**: pure functions turning a Claude Agent SDK message stream and a Codex rollout line into protocol events, for the client's in-page archive reader. Of the three agent adapters that drove a vendor process, two — Claude Agent SDK and Codex app-server — were ported to `crates/cadre-adapter` (with the Claude SDK protocol client itself in `crates/cadre-claude-sdk`) and deleted; the third, Codex `codex-sdk`, was **retired** rather than ported (never the default, no Rust equivalent), so `codex` is driven by the app-server adapter alone. |
| `@cadre/transport` | Local WebSocket server + client carrying protocol messages, with broadcast and per-request targeted replies, a browser-safe client entry, `RelayTransportClient` (E2E-encrypted relay mode with a WebRTC data path, Phase 4), and `MultiMachineTransport` (Phase 5 — pools one relay client per machine for cross-machine fan-out). |
| `cadre-cli` | **Rust, not TypeScript** (`crates/cadre-cli`). The CLI and the composition root: daemon lifecycle, relay enrolment, session spawn/attach/run, machine sharing. The TypeScript `cadre` package it was ported from was deleted once the port was complete. [Full surface below](#the-cli). |
| `@cadre/client` | The desktop GUI — React + a Tauri 2 shell: session sidebar, live transcript, attributed send, inline permission approval, and a relay machine picker with cross-machine fan-out + capability-filtered spawn, over the same protocol/transport. |
| `@cadre/api` | **Go, not TypeScript**, and the one package outside `packages/` — it lives at `services/api`. Two binaries and the whole server side: `cadre-api` (identity, accounts, tokens, devices, recovery, workspaces, projects, members, invites, auth keys, enrolment) and `cadre-relay` (the `/relay/v1` raw-WebSocket ingress, machine & session registry, boxed key grants, `relay.frame` ciphertext forwarding with relay-verified sender stamping + targeted replies, machine shares, presence, and the archive control plane). Self-host stack in `deploy/`. |
| `@cadre/web` | The browser sign-in surface the gateway serves: `/login`, `/register`, `/verify`, and the `cadre login` device-approval page at `/device`. Seven files of React; it imports nothing and talks to `cadre-api` over same-origin fetch. |
| `@cadre/crypto` | Browser-safe nacl wrapper (ed25519 identities, ed2curve conversion, secretbox/box) shared by the daemon, transport, CLI, and GUI. Survives the Rust port for the webview's sake. |

### `crates/` — the Rust port

A fifteen-crate Cargo workspace, deliberately not at the repo root (`packages/client/src-tauri`
is a standalone crate outside it). Built and tested in CI — `cargo test --workspace --locked
--no-fail-fast`, run from `crates/` — but **not yet packaged into anything a user installs**.
`pnpm -r build` does not touch it.

| Crate | Replaces |
| --- | --- |
| `cadred` | The composition root — the daemon half of the deleted `packages/cli`. |
| `cadre-daemon` | The session core: a `SessionManager` that drives adapters, owns `sessionId`/`seq`/`ts`, tracks session summaries, and buffers events for attach/replay. Was `packages/daemon`. |
| `cadre-adapter`, `cadre-claude-sdk` | `packages/adapter`'s daemon half. |
| `cadre-protocol` | Generated types + binding logic. Never reads the Zod source; consumes the emitted JSON Schema. |
| `cadre-transport`, `cadre-relay-client`, `cadre-webrtc`, `cadre-forwarder` | `packages/transport`'s daemon half. |
| `cadre-crypto` | `packages/crypto`'s daemon half. |
| `cadre-shell`, `cadre-fs`, `cadre-vcs`, `cadre-archive`, `cadre-daemon-support` | The daemon's shell, filesystem, VCS, archival and discovery subsystems. |

`crates/cadre-cli` **is** the CLI that ships, and `crates/cadred` **is** the daemon. The
TypeScript `packages/cli` and `packages/daemon` they were ported from have both been deleted,
and the desktop app runs the Rust binary as a bundled sidecar.

## Getting started

**Node.js 22 or newer is a requirement today, not just a build dependency** — though no longer
for CADRE itself. The desktop app and the CLI are native binaries now; what still needs Node is
the **agent adapters** they spawn, the Claude Agent SDK among them. The runtime is not bundled:
CADRE takes the Node it finds on your machine (`CADRE_NODE`, then `PATH`, then the usual
version-manager locations), and refuses with a named version and an override rather than
starting on anything older. Set `CADRE_NODE` to an absolute path to a `node` executable to pin
one.

> Retiring this requirement is the point of the Rust port: a self-contained `cadred` binary
> needs no Node on the user's machine. Until `crates/` is packaged, the requirement stands.

Full walkthrough — prerequisites, relay enrolment, the desktop app, and what is known
broken — is in **[docs/install.md](./docs/install.md)**. The short version:

```bash
pnpm install                                # Node 22+, pnpm 11.5.2
pnpm -r build                               # every package: they consume each other's built dist
pnpm -r --workspace-concurrency=1 test      # serialise it, see below
```

> Run `pnpm -r build` before anything else. Downstream packages — transport, cli, client —
> import their siblings from `dist`, so a stale build makes the app behave like old code
> and can make a test pass for the wrong reason.

> Serialise the suite. Run unbounded, pnpm starts every package's tests at once and each
> spawns a Vitest worker per core, which can kill Node's module loader *after* printing a
> green summary. Making the bound the default is
> [#26](https://github.com/AlayaGear/gear-cadre/pull/26).

Run the engine locally (two terminals):

```bash
# terminal 1 — start the daemon
cargo run --manifest-path crates/Cargo.toml -p cadre-cli -- up   # ws://127.0.0.1:7878

# terminal 2 — spawn a session and drive it over stdin
cargo run --manifest-path crates/Cargo.toml -p cadre-cli --   spawn --vendor claude --permissions prompt
```

`pnpm dev:daemon` is the first line by another name. Build it once with
`cargo build --manifest-path crates/Cargo.toml -p cadre-cli` and
`crates/target/debug/cadre` is the binary the desktop app also resolves.

Or drive the same daemon from the desktop GUI:

```bash
pnpm --filter @cadre/client dev     # Vite dev server on http://localhost:3000
pnpm --filter @cadre/client tauri dev   # native window (needs the Rust toolchain)
```

Spawning a real session needs the corresponding agent CLI/SDK and credentials installed; the test suite itself runs fully offline.

## The CLI

`cadre` is the whole control surface, and it is the binary the desktop app spawns —
packaged as a Tauri sidecar, with nothing behind it. This table mirrors the usage text in
`crates/cadre-cli/src/usage.rs` — run any unrecognised command (or `cadre` with no
arguments) to print it; there is no `--help`.

| Command | What it does |
| --- | --- |
| `cadre --version` | `cadre <v> (protocol <v>, node <v>)` — the line to quote in a bug report. |
| `cadre up [--port n] [--no-mirror] [--state-dir p]` | The daemon, in the foreground. |
| `cadre daemon start\|stop\|restart\|status\|logs` | Detached daemon lifecycle. Every verb takes `--json`; `logs` takes `--lines` and `--follow`. **Nothing supervises a daemon started this way.** |
| `cadre daemon mirror [on\|off]` | Read or set whether the daemon adopts Claude and Codex conversations you started in your own terminal (read-only). On by default; stored in `config.json` and read when a daemon starts, so a change applies to the next one. Also a switch in the desktop app's Connection settings. |
| `cadre daemon enable\|disable` | Register (or remove) a per-user OS-login entry, no admin rights. What it promises differs per platform, and `status` reprints which you have. |
| `cadre login <relay-url>` | Sign in as a human: approve the device code in the browser this opens. |
| `cadre login <relay-url> --key <auth-key>` | Enrol **this machine** into the workspace the auth key was minted for. |
| `cadre bindings` | List this machine's relay bindings. To remove one, delete `bindings/<bindingId>.json` under the CADRE config directory (`~/.cadre`, or `$CADRE_CONFIG_DIR`) and restart the daemon. `cadre logout` will not do it: it signs an account out and keeps the binding by design. |
| `cadre logout [relay-url]` | Sign one account out: revoke its refresh token and stop acting as it. Keeps the device keypair (archive grants are sealed to it), this machine's binding, and running sessions. |
| `cadre ps [--url <relay-url>]` | Every machine you can reach and the sessions on it. |
| `cadre attach <sessionId>` | Join a session already running, here or on another machine. |
| `cadre spawn --vendor claude\|codex [--machine <id>] [--relay-only] …` | Start a session — locally, or on another machine via the relay. |
| `cadre run claude [-- <claude args>]` | Launch the *real* Claude CLI under a daemon-owned terminal with yours attached, so the session is shared from its first byte. Needs a TTY. Claude only, on purpose. |
| `cadre users` / `cadre share <machineId> <userId> [--role collaborator\|observer]` | Who else is on the relay, and giving one of them access to this machine. |

Two retired commands, kept only to print their own replacement:

- **`cadre pair`** — pairing codes were replaced by the workspace auth keys `cadre login
  --key` takes.
- **`cadre login <relay-url> <code>`** — user invite codes were replaced by the device
  flow. The two working enrolments are the ones in the table above.

## Status & roadmap

**Phases 0 through 5 are complete** — the relay (0a/0b/0c), the engine and CLI (1a), the
desktop GUI (1b), the read-only mirror and take-over (2), multi-human collaboration as 3R
machine sharing over the relay (3), the WebRTC P2P transport (4), and multi-machine
fan-out (5). See Packages above, and DESIGN.md §11 for the plan and its deferred items.
Phase 6 — audit log, role enforcement, multi-tenancy, OIDC, encrypted transcript archival
— is next.

## Contributing

[CONTRIBUTING.md](./CONTRIBUTING.md) covers setup, the component vocabulary, versioning,
the project board, and commit conventions (Conventional Commits, scoped with the component
names above). [CLAUDE.md](./CLAUDE.md) holds the extra conventions for agent-assisted work.
Everyone taking part is expected to follow the
[Code of Conduct](./CODE_OF_CONDUCT.md).

## Security

Please **do not** open a public issue for a vulnerability. [SECURITY.md](./SECURITY.md) explains
how to report one privately, what to expect after you do (acknowledgement within 3 business days,
a fixed release within 90 days) and which versions receive fixes: the latest release and `main`.

Security-sensitive paths (crypto, authentication, tokens, recovery, the local daemon socket) have
code owners in [`.github/CODEOWNERS`](./.github/CODEOWNERS). Dependencies are kept current by
[Dependabot](./.github/dependabot.yml) and audited on every change by
[`cargo deny`, `govulncheck` and `pnpm audit`](./.github/workflows/audit.yml), with
[CodeQL](./.github/workflows/codeql.yml) code scanning once the repository is public.

## License

[MIT](./LICENSE) © Liu Yihao.

## Trademark notice

Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.
