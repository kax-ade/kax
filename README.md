# CADRE

**CADRE · Agents · Daemons · Remote Engineers** — a multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.

Think "Claude Desktop for distributed teams": view and steer agent sessions running on any connected machine, with multiple humans collaborating live, over a peer-to-peer data path.

> **Status:** Phases 1a (the engine), 1b (the desktop GUI), 2 (read-only mirror + take-over), 0a/0b/0c (the relay: core, E2E forwarding, relay-wide presence), 3R (machine sharing — multi-human over relay), 4 (P2P transport — WebRTC data channels + relay signaling/TURN, socket.io floor retained), and 5 (multi-machine fan-out — one client driving sessions across many machines, `cadre ps`/`attach`) are built and tested end-to-end. The remaining phase — hardening / SaaS prep — is still to come. See [DESIGN.md](./DESIGN.md).

## What it does

- **Multi-agent** — many Claude Code / Codex sessions run in parallel.
- **Multi-machine** — sessions run across different machines (your desktop, a teammate's box, a VM), all visible from one client.
- **Multi-human** — multiple people view the same live session and send messages to it, with presence and attribution.
- **Remote view + send** — list sessions on other machines, open a live transcript, and inject messages.

## Architecture at a glance

Three tiers. The relay handles discovery and signaling; in the interim Phase 0b relay mode it also forwards session data — but only as `relay.frame` ciphertext envelopes it cannot read. The target data path remains peer-to-peer, end-to-end encrypted.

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
| `@cadre/transport` | Local WebSocket server + client carrying protocol messages, with broadcast and per-request targeted replies, a browser-safe client entry, `RelayTransportClient` (E2E-encrypted relay mode with a WebRTC data path, Phase 4), and `MultiMachineTransport` (Phase 5 — pools one relay client per machine for cross-machine fan-out). |
| `cadre` | The CLI: `cadre up` (daemon), `cadre pair` / `cadre login` (relay enrollment), `cadre users` / `cadre share` (machine sharing), `cadre spawn` (client, local WebSocket or `--machine` relay mode), and `cadre ps` / `cadre attach` (multi-machine roster + attach, Phase 5). |
| `@cadre/client` | The desktop GUI — React + a Tauri 2 shell: session sidebar, live transcript, attributed send, inline permission approval, and a relay machine picker with cross-machine fan-out + capability-filtered spawn, over the same protocol/transport. |
| `cadre-relay` | The relay (Phases 0a + 0b + 0c + 3R): keypair challenge/response auth, invite/pairing enrollment, machine & session registry, boxed key grants, `relay.frame` ciphertext forwarding with relay-verified sender stamping + targeted replies, machine shares, and relay-authenticated presence (Redis-backed behind `REDIS_URL`) over Fastify + socket.io + Postgres; self-host stack in `deploy/`. |
| `@cadre/crypto` | Browser-safe nacl wrapper (ed25519 identities, ed2curve conversion, secretbox/box) shared by the relay, daemon, transport, CLI, and GUI. |

Next up: hardening / SaaS prep (Phase 6). (The read-only mirror landed in Phase 2; relay-wide presence in Phase 0c; machine sharing in Phase 3R; the P2P WebRTC transport in Phase 4; multi-machine fan-out in Phase 5.)

## Getting started

```bash
pnpm install          # Corepack provisions pnpm; Node 22+
pnpm -r build         # build every package first — packages consume each other's built dist
pnpm -r test          # run the suite (live-vendor/relay tests skipped without env)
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

**Phases 1a, 1b, 2, 0 (0a + 0b + 0c), 3R (machine sharing over relay), 4 (P2P transport), and 5 (multi-machine fan-out) are complete** — see Packages above. The phased build plan (DESIGN.md §11) continues with SaaS hardening (6).

## Contributing

Commit conventions are documented in [CLAUDE.md](./CLAUDE.md) (Conventional Commits, with scopes drawn from the components above).

## License

[MIT](./LICENSE) © Liu Yihao.

## Trademark notice

Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.
