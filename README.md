# CADRE

**CADRE · Agents · Daemons · Remote Engineers** — a multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.

Think "Claude Desktop for distributed teams": view and steer agent sessions running on any connected machine, with multiple humans collaborating live, over a peer-to-peer data path.

> **Status: Phases 0 through 5 are built and tested end-to-end** — the relay (0a core, 0b E2E forwarding, 0c relay-wide presence), the engine (1a) and desktop GUI (1b), the read-only mirror + take-over (2), multi-human collaboration, which shipped as 3R machine sharing over the relay (3), the WebRTC P2P transport with the socket floor retained (4), and multi-machine fan-out (5). Phase 6 — hardening / SaaS prep — is the only one left. See [DESIGN.md §11](./DESIGN.md#11-phased-build-plan).
>
> This is a **preview**: there is no installer yet ([#8](https://github.com/AlayaCapybara/gear-cadre/issues/8)), so you build from source. Start at **[docs/install.md](./docs/install.md)**, and keep **[docs/troubleshooting.md](./docs/troubleshooting.md)** open.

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
| **@cadre/protocol** | Shared TypeScript types — one source of truth across daemon, relay, and client. |

See [DESIGN.md](./DESIGN.md) for the full architecture, prior-art analysis, transport options, security model, and phased build plan.

## Tech stack

TypeScript for everything a user runs: Node for the daemon and CLI, React + Tauri 2 for the desktop client, Rust only in the Tauri shell and an optional P2P sidecar. tweetnacl for E2E crypto.

**Go for the two server binaries** (`packages/api`), on Postgres and Redis, with goose for migrations. See [DESIGN.md §12](./DESIGN.md).

## Packages

A pnpm monorepo (`packages/*`). Eight TypeScript packages and one Go module, all built and in
use today; none is published to a registry — see [install](./docs/install.md).

The server side is Go. `packages/api` holds both service binaries and is the only Go module here;
everything a client runs is TypeScript. A `cadre-relay` written in TypeScript existed until
2026-08-16 and is gone -- the [migration spec](./docs/superpowers/specs/2026-08-16-delete-the-typescript-relay.md)
is the record of what moved and what was lost with it.

| Package | Purpose |
| --- | --- |
| `@cadre/protocol` | Vendor-agnostic wire schema — Zod schemas + inferred types for commands (spawn, input, permission decision, session list/attach) and events (session event, list result, lifecycle) (DESIGN.md §8). |
| `@cadre/adapter` | Three agent adapters behind one interface: Claude (Agent SDK), Codex (codex-sdk), Codex (app-server) — each normalizing into protocol events. |
| `cadred` | The session core: a `SessionManager` that drives adapters, owns `sessionId`/`seq`/`ts`, tracks session summaries, and buffers events for attach/replay. |
| `@cadre/transport` | Local WebSocket server + client carrying protocol messages, with broadcast and per-request targeted replies, a browser-safe client entry, `RelayTransportClient` (E2E-encrypted relay mode with a WebRTC data path, Phase 4), and `MultiMachineTransport` (Phase 5 — pools one relay client per machine for cross-machine fan-out). |
| `cadre` | The CLI and the composition root: daemon lifecycle, relay enrolment, session spawn/attach/run, machine sharing. [Full surface below](#the-cli). |
| `@cadre/client` | The desktop GUI — React + a Tauri 2 shell: session sidebar, live transcript, attributed send, inline permission approval, and a relay machine picker with cross-machine fan-out + capability-filtered spawn, over the same protocol/transport. |
| `@cadre/api` | **Go, not TypeScript.** Two binaries and the whole server side: `cadre-api` (identity, accounts, tokens, devices, recovery, workspaces, projects, members, invites, auth keys, enrolment) and `cadre-relay` (the `/relay/v1` raw-WebSocket ingress, machine & session registry, boxed key grants, `relay.frame` ciphertext forwarding with relay-verified sender stamping + targeted replies, machine shares, presence, and the archive control plane). Self-host stack in `deploy/`. |
| `@cadre/web` | The browser sign-in surface the gateway serves: `/login`, `/register`, `/verify`, and the `cadre login` device-approval page at `/device`. Seven files of React; it imports nothing and talks to `cadre-api` over same-origin fetch. |
| `@cadre/crypto` | Browser-safe nacl wrapper (ed25519 identities, ed2curve conversion, secretbox/box) shared by the daemon, transport, CLI, and GUI. |

## Getting started

**Node.js 22 or newer is a requirement, not just a build dependency.** No runtime is bundled: the
desktop app runs its engine on the Node it finds on your machine (`CADRE_NODE`, then `PATH`, then
the usual version-manager locations), and refuses with a named version and an override rather than
starting on anything older. Set `CADRE_NODE` to an absolute path to a `node` executable to pin one.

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
> [#26](https://github.com/AlayaCapybara/gear-cadre/pull/26).

Run the engine locally (two terminals):

```bash
# terminal 1 — start the daemon
node packages/cli/dist/bin.js up                 # ws://127.0.0.1:7878

# terminal 2 — spawn a session and drive it over stdin
node packages/cli/dist/bin.js spawn --vendor claude --permissions prompt
```

Or drive the same daemon from the desktop GUI:

```bash
pnpm --filter @cadre/client dev     # Vite dev server on http://localhost:3000
pnpm --filter @cadre/client tauri dev   # native window (needs the Rust toolchain)
```

Spawning a real session needs the corresponding agent CLI/SDK and credentials installed; the test suite itself runs fully offline.

## The CLI

`cadre` is the whole control surface, and it carries the engine the desktop app spawns.
This table mirrors the usage text in `packages/cli/src/cli.ts` — run any unrecognised
command (or `cadre` with no arguments) to print it; there is no `--help`.

| Command | What it does |
| --- | --- |
| `cadre --version` | `cadre <v> (protocol <v>, node <v>)` — the line to quote in a bug report. |
| `cadre up [--port n] [--no-mirror] [--state-dir p]` | The daemon, in the foreground. |
| `cadre daemon start\|stop\|restart\|status\|logs` | Detached daemon lifecycle. Every verb takes `--json`; `logs` takes `--lines` and `--follow`. **Nothing supervises a daemon started this way.** |
| `cadre daemon enable\|disable` | Register (or remove) a per-user OS-login entry, no admin rights. What it promises differs per platform, and `status` reprints which you have. |
| `cadre login <relay-url>` | Sign in as a human: approve the device code in the browser this opens. |
| `cadre login <relay-url> --key <auth-key>` | Enrol **this machine** into the workspace the auth key was minted for. |
| `cadre bindings` / `cadre logout --relay <url>` | List / remove this machine's relay bindings. |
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

## License

[MIT](./LICENSE) © Liu Yihao.

## Trademark notice

Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.
