# CADRE

**CADRE · Agents · Daemons · Remote Engineers** — a multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.

Think "Claude Desktop for distributed teams": view and steer agent sessions running on any connected machine, with multiple humans collaborating live, over a peer-to-peer data path.

> **Status:** Phase 1a — the engine — is built: five TypeScript packages (111 passing tests) prove programmatic agent control end-to-end, from a `cadre spawn` client through the daemon and adapters and back. The remaining phases (desktop GUI, relay, P2P transport, multi-human) are still at the design stage. See [DESIGN.md](./DESIGN.md).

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

A pnpm + TypeScript monorepo (`packages/*`). Built so far (Phase 1a):

| Package | Purpose |
| --- | --- |
| `@cadre/protocol` | Vendor-agnostic wire schema — Zod schemas + inferred types for commands and events (DESIGN.md §8). |
| `@cadre/adapter` | Three agent adapters behind one interface: Claude (Agent SDK), Codex (codex-sdk), Codex (app-server) — each normalizing into protocol events. |
| `cadred` | The session core: a `SessionManager` that drives adapters and owns `sessionId`/`seq`/`ts`. |
| `@cadre/transport` | Local WebSocket server + client carrying protocol messages (swappable for P2P in Phase 4). |
| `cadre` | The CLI: `cadre up` (daemon) and `cadre spawn` (client). |

Not yet built: the desktop GUI, `cadre-relay`, and the P2P transport.

## Getting started

```bash
pnpm install          # Corepack provisions pnpm; Node 22+
pnpm -r build         # build every package
pnpm -r test          # run the suite (111 tests; live-vendor tests skipped)
```

Run the engine locally (two terminals):

```bash
# terminal 1 — start the daemon
node packages/cli/dist/bin.js up                 # ws://127.0.0.1:7878

# terminal 2 — spawn a session and drive it over stdin
node packages/cli/dist/bin.js spawn --vendor claude --permissions prompt
```

Spawning a real session needs the corresponding agent CLI/SDK and credentials installed; the test suite itself runs fully offline.

## Status & roadmap

**Phase 1a (engine + CLI) is complete** — see Packages above. The phased build plan (DESIGN.md §11) continues through the desktop GUI (1b), read-only mirroring (2), multi-human collaboration (3), P2P transport (4), multi-machine fan-out (5), and SaaS hardening (6); `cadre-relay` (Phase 0) is still to come.

## Contributing

Commit conventions are documented in [CLAUDE.md](./CLAUDE.md) (Conventional Commits, with scopes drawn from the components above).

## License

[MIT](./LICENSE) © Liu Yihao.

## Trademark notice

Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.
