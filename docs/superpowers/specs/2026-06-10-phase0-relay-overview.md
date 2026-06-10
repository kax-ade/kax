# Phase 0 — Relay: decomposition & locked decisions

Phase 0 builds `cadre-relay` (DESIGN.md §4.3): the signaling/discovery control plane.
This overview records the phase-level decisions and the sub-project decomposition;
each sub-project gets its own design spec + implementation plan (the Phase 3 pattern).

## Locked decisions (2026-06-10)

| Decision | Choice | Why |
| --- | --- | --- |
| Language/stack | **TypeScript** — Node + Fastify + socket.io + Prisma | Relay is I/O-light signaling+registry (coturn carries the heavy TURN bytes, per the NAT spike); TS shares `@cadre/protocol` zod schemas across daemon/client/relay — one source of truth; mirrors Happy (~1.3k LOC MIT reference) for selective code lift. Go/Rust would be a parallel-schema tax on the least performance-critical component. |
| Interim data path | **E2E relay forwarding (Happy model)** | Until Phase 4's WebRTC path lands, the relay forwards E2E-encrypted session frames (sees only ciphertext). Remote access works the day Phase 0 ships; Phase 4 demotes the relay to signaling + TURN fallback. |
| Auth | **Public-key challenge/response** (ed25519/tweetnacl) | No passwords, no third-party infra; the same keys anchor §10 E2E encryption and back-fill Phase 3's deferred "real identity". OIDC (Ory Hydra) deferred to SaaS. |
| Storage | **Postgres + Redis from day one** | Happy parity for maximal lift; multi-node-ready. Self-host = docker-compose (relay, coturn, Postgres, Redis). |
| SDP/ICE + TURN credential surface | **Deferred to Phase 4** | Nothing consumes it until the WebRTC `ClientSocket` adapter exists; the contract is recorded in the NAT spike findings (signaling rooms, coturn REST-API/HMAC ephemeral credentials). |

## Sub-projects

| Sub | Scope | Spec |
| --- | --- | --- |
| **0a — Relay core** | Fastify + socket.io skeleton; keypair auth + challenge/response; invite/pairing enrollment; machine & session registry; docker-compose deployment | `2026-06-10-phase0a-relay-core-design.md` |
| **0b — E2E forwarding + transport integration** | tweetnacl per-session keys; ciphertext forwarding rooms; `@cadre/transport` relay mode (daemon dials out; client/CLI connect via relay) | `2026-06-10-phase0b-e2e-forwarding-design.md` |
| **0c — Relay-wide presence** | Redis pub/sub presence; upgrades Phase 3a presence to relay-authenticated identities across machines | `2026-06-10-phase0c-relay-presence-design.md` |

Order is strict: 0b needs 0a's auth/connections; 0c needs 0b's connected population.

## What Phase 0 unblocks

- Phase 3 deferred items: real authentication / trustworthy identity, persistent
  per-machine roles (3d), real HumanLayer/Slack contact channel hosting surface (3e).
- Phase 4: the signaling + TURN credential surface slots into the 0a service.
- Phase 5: multi-machine fan-out rides the 0a registry.

## References

- DESIGN.md §4.3 (component), §9 (connectivity — validated by the NAT spike), §10
  (security model), §11 (phase plan).
- NAT spike findings: `2026-06-10-nat-traversal-spike-findings.md` (relay requirements:
  ephemeral TURN credentials, coturn pairing, scoped signaling rooms).
- Happy server (slopus/happy, MIT) — reference implementation to study/lift selectively.
