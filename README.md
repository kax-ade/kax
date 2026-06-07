# CADRE

**CADRE · Agents · Daemons · Remote Engineers** — a multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.

Think "Claude Desktop for distributed teams": view and steer agent sessions running on any connected machine, with multiple humans collaborating live, over a peer-to-peer data path.

> **Status:** Design stage. The architecture is specified in [DESIGN.md](./DESIGN.md); no runtime code exists yet.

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
| **cadre** (CLI) | Thin first front-end and permanent control surface — spawn, stream, send, approve; `cadre up`, `cadre attach`, `cadre ps`. |
| **Desktop client** | React + TypeScript in Tauri 2: machine/session lists, live transcripts, send, approve. |
| **@cadre/protocol** | Shared TypeScript types — one source of truth across daemon, relay, and client. |

See [DESIGN.md](./DESIGN.md) for the full architecture, prior-art analysis, transport options, security model, and phased build plan.

## Tech stack

TypeScript-first throughout. Node for the daemon and relay; React + Tauri 2 for the desktop client; Rust only in the Tauri shell and an optional P2P sidecar. tweetnacl for E2E crypto. See [DESIGN.md §12](./DESIGN.md).

## Status & roadmap

The project is at the design stage. The phased build plan (DESIGN.md §11) runs from self-hosting the relay (Phase 0) through engine + CLI, desktop GUI, read-only mirroring, multi-human collaboration, P2P transport, multi-machine fan-out, and SaaS hardening.

## Contributing

Commit conventions are documented in [CLAUDE.md](./CLAUDE.md) (Conventional Commits, with scopes drawn from the components above).

## License

[MIT](./LICENSE) © Liu Yihao.

## Trademark notice

Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.
