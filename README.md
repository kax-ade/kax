# CADRE

**CADRE · Agents · Daemons · Remote Engineers** — a multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.

Think "Claude Desktop for distributed teams": view and steer agent sessions running on any connected machine, with multiple humans collaborating live, over a peer-to-peer data path.

> **Status:** Phases 1a (the engine) and 1b (the desktop GUI) are built — six TypeScript packages (158 passing tests) prove programmatic agent control end-to-end from both a CLI and a React/Tauri desktop client, through the daemon and adapters and back. The remaining phases (relay, P2P transport, multi-human, read-only mirror) are still at the design stage. See [DESIGN.md](./DESIGN.md).

## What it does

- **Multi-agent** — many Claude Code / Codex sessions run in parallel.
- **Multi-machine** — sessions run across different machines (your desktop, a teammate's box, a VM), all visible from one client.
- **Multi-human** — multiple people view the same live session and send messages to it, with presence and attribution.
- **Remote view + send** — list sessions on other machines, open a live transcript, and inject messages.

## Architecture at a glance

Three tiers. The relay handles discovery and signaling only; session data flows peer-to-peer, end-to-end encrypted.

```
  Remote Engineers (CLI + desktop clients)
        │  auth · presence · discovery · signaling (ciphertext only)
   ┌────▼─────┐
   │ cadre-relay │  control plane — never sees session payloads
   └────┬─────┘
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
| **cadre-relay** | Deliberately "dumb" control plane: auth, registry, presence, handshake brokering, TURN coordination. Stores only ciphertext + routing metadata. |
| **cadre** (CLI) | Thin first front-end and permanent control surface — spawn, stream, send, approve. Today: `cadre up` (daemon) and `cadre spawn` (client); `attach`/`ps` planned. |
| **Desktop client** | React + TypeScript in Tauri 2: machine/session lists, live transcripts, send, approve. |
| **@cadre/protocol** | Shared TypeScript types — one source of truth across daemon, relay, and client. |

See [DESIGN.md](./DESIGN.md) for the full architecture, prior-art analysis, transport options, security model, and phased build plan.

## Tech stack

TypeScript-first throughout. Node for the daemon and relay; React + Tauri 2 for the desktop client; Rust only in the Tauri shell and an optional P2P sidecar. tweetnacl for E2E crypto. See [DESIGN.md §12](./DESIGN.md).

## Packages

A pnpm + TypeScript monorepo (`packages/*`). Built so far (Phases 1a + 1b):

| Package | Purpose |
| --- | --- |
| `@cadre/protocol` | Vendor-agnostic wire schema — Zod schemas + inferred types for commands (spawn, input, permission decision, session list/attach) and events (session event, list result, lifecycle) (DESIGN.md §8). |
| `@cadre/adapter` | Three agent adapters behind one interface: Claude (Agent SDK), Codex (codex-sdk), Codex (app-server) — each normalizing into protocol events. |
| `cadred` | The session core: a `SessionManager` that drives adapters, owns `sessionId`/`seq`/`ts`, tracks session summaries, and buffers events for attach/replay. |
| `@cadre/transport` | Local WebSocket server + client carrying protocol messages, with broadcast and per-request targeted replies and a browser-safe client entry (swappable for P2P in Phase 4). |
| `cadre` | The CLI: `cadre up` (daemon) and `cadre spawn` (client). |
| `@cadre/client` | The desktop GUI — React + a Tauri 2 shell: session sidebar, live transcript, attributed send, inline permission approval, over the same protocol/transport. |
| `cadre-relay` | The relay core (Phase 0a): keypair challenge/response auth, invite/pairing enrollment, machine & session registry over Fastify + socket.io + Postgres; self-host stack in `deploy/`. |

Not yet built: the relay's E2E forwarding + presence (Phases 0b/0c) and the P2P (WebRTC) transport. (The read-only mirror landed in Phase 2.)

## Getting started

```bash
pnpm install          # Corepack provisions pnpm; Node 22+
pnpm -r build         # build every package first — packages consume each other's built dist
pnpm -r test          # run the suite (158 tests; live-vendor tests skipped)
```

> Run `pnpm -r build` before `pnpm -r test`: downstream packages (transport, cli, client) import sibling packages from their built `dist`, so a stale build makes their tests fail against an old schema.

Run the engine locally (two terminals):

```bash
# terminal 1 — start the daemon
node packages/cli/dist/bin.js up                 # ws://127.0.0.1:7878

# terminal 2 — spawn a session and drive it over stdin
node packages/cli/dist/bin.js spawn --vendor claude --permissions prompt
```

Or drive the same daemon from the desktop GUI:

```bash
pnpm --filter @cadre/client dev     # Vite dev server (browser)
pnpm --filter @cadre/client tauri dev   # native window (needs the Rust toolchain)
```

Spawning a real session needs the corresponding agent CLI/SDK and credentials installed; the test suite itself runs fully offline.

## Status & roadmap

**Phases 1a (engine + CLI) and 1b (desktop GUI) are complete** — see Packages above. The phased build plan (DESIGN.md §11) continues through read-only mirroring (2), multi-human collaboration (3), P2P transport (4), multi-machine fan-out (5), and SaaS hardening (6); `cadre-relay` (Phase 0) is still to come.

## Contributing

Commit conventions are documented in [CLAUDE.md](./CLAUDE.md) (Conventional Commits, with scopes drawn from the components above).

## License

[MIT](./LICENSE) © Liu Yihao.

## Trademark notice

Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.
