# Phase 5 — Multi-machine fan-out: overview

> Status: Designed · Date: 2026-06-14 · DESIGN.md §3, §4.1, §4.4, §4.5, §11 ·
> Depends on Phase 0 (relay core / E2E forwarding / relay presence), Phase 3R (machine
> sharing), and Phase 4 (P2P transport).

Phase 5 makes a single client **see and drive sessions across many machines at once**.
DESIGN.md §11 scopes it as: "Many cadred daemons advertise capabilities; client
lists/opens sessions across machines; daemon↔daemon links if needed." Borrows: Multica
(per-machine daemons advertising capabilities to a router) and Orca (fleet UX).

## 1. What already exists (and why Phase 5 is mostly a client change)

The relay has been the **cross-machine registry authority since Phase 0a**, and nothing
about that needs to change:

- `GET /machines` returns *all* machines (owned + shared) with online flags; the daemon
  uplinks session lifecycle (`uplink.hello` / `uplink.session.upsert` / `removed`); the
  relay broadcasts `registry.machine.online/offline` and `registry.session.upsert/removed`
  to every connected client (the `clients` room).
- E2E key grants are already multi-machine and multi-grantee (3R): a user fetches all
  their grants for a machine via `GET /machines/:id/keys`; `RelayTransportClient` already
  decrypts that machine's frames.
- The GUI `createRelayRegistry` socket already receives the all-machines list and live
  machine online/offline events; the store already keeps a `machines` Map.

So the relay and daemon are **already fan-out-ready**. The gap is entirely on the client:

| Today (single-machine) | Phase 5 (fan-out) |
| --- | --- |
| `RelayTransportClient` binds to **one** `machineId`; the engine holds one transport. | A multiplexing transport holds **one `RelayTransportClient` per accessible online machine** and merges their event streams. |
| `session.list.result` **replaces** the whole store session map. | Sessions are keyed by `(machineId, sessionId)` and **merged** across machines. |
| `spawn` hardcodes `machineId: "gui"`; the daemon ignores it. | `spawn` targets a **chosen** machine; the transport routes the frame to that machine's client. |
| Machines advertise only a name. | Machines advertise **capabilities** (which vendors they can spawn) so the spawn UI offers only supported vendors per machine. |
| CLI spawns-and-attaches one new session per invocation; no `ps`/`attach`. | CLI gains `cadre ps` (fan-out roster) and `cadre attach <sessionId>` (resolve owning machine, attach). |

## 2. Decisions (autonomous, recorded 2026-06-14)

- **D1 — Multi-machine = client fan-out.** A new multiplexing transport
  (`MultiMachineTransport`, `@cadre/transport`) owns a pool of `RelayTransportClient`s
  keyed by `machineId`. It routes outbound commands to the right machine and fans inbound
  events up to one merged handler. This **reuses all existing per-machine E2E crypto,
  WebRTC data-path, and 3R attribution unchanged** — each pooled client is exactly today's
  `RelayTransportClient`.

- **D2 — Cross-machine roster = union of per-machine `session.list.result`s**, keyed by
  `(machineId, sessionId)`. Machine connect/disconnect is driven by the registry's
  `registry.machine.online/offline` events. We deliberately do **not** decrypt
  `RegistrySession.encryptedMeta` in the registry layer: that meta is sealed under the
  *session* key, so reusing the per-machine client (which already holds the grants and
  decrypts) avoids forking the decryption path. The registry's `registry.session.*` events
  remain a coarse hint and stay unused for the authoritative roster.
  - *Cost accepted:* one relay socket per accessible online machine, plus the registry
    socket. Fine for v1 fleet sizes (a handful of machines). Single-socket multiplexing
    across machines is a Phase 6 optimization, recorded as a tracked scaling note.
  - *Laziness:* the WebRTC data path per machine is established by the existing
    `RelayTransportClient` machinery; the socket floor is the always-on carrier. Pooled
    clients connect eagerly to populate the roster; a `connectMode` knob lets the CLI keep
    `ps` cheap (socket floor only, no per-machine WebRTC).

- **D3 — Capability advertisement.** `MachineInfo` gains `capabilities: Vendor[]` (the
  vendors the daemon has an available adapter for). The daemon reports them in
  `uplink.hello`; the relay stores latest-known caps on the machine row and surfaces them
  in `GET /machines` and `registry.machine.online`. Empty/absent = unknown (older daemon)
  → the UI shows the machine but offers no per-vendor spawn. See 5a.

- **D4 — Spawn targets a chosen machine.** The GUI spawn affordance becomes a machine +
  vendor picker (vendors filtered by that machine's `capabilities`); `session.spawn`
  carries the real `machineId`; the multiplexing transport routes it. See 5b.

- **D5 — CLI multi-machine surface.** `cadre ps` lists every accessible machine and its
  sessions (online machines via the fan-out roster). `cadre attach <sessionId>` resolves
  the owning machine from the registry, connects that one machine, and attaches to the
  existing session (stream + send). See 5c.

- **D6 — daemon↔daemon links: DEFERRED (not built in Phase 5).** DESIGN scopes them as
  "if needed," and they are **not** needed for the client-fan-out model: the relay already
  brokers client↔each-daemon, so a client reaches every machine directly. The only thing
  daemon↔daemon would add is one daemon *orchestrating* sessions on another (e.g. a lead
  daemon spawning work on peers) — not a v1 use case. Revisit in a later phase if a
  daemon-orchestration feature lands. Recorded so the absence is a decision, not a gap.

## 3. Sub-phase decomposition

Mirrors the 0a/0b/0c and 4a/4b/4c cadence — each independently testable and shippable.

- **5a — Capability advertisement (control plane).** `MachineInfo.capabilities`, an
  `AdapterRegistry.availableVendors()` source, daemon reports via `uplink.hello`, relay
  stores + surfaces. Additive and fully CI-testable; no client behavior change yet.
  Spec: `2026-06-14-phase5a-capabilities-design.md`.

- **5b — Cross-machine fan-out roster + GUI (the core).** `MultiMachineTransport`, engine
  uses it, store merges sessions by `(machineId, sessionId)`, spawn targeting, GUI machine
  + vendor picker. Two-user / two-machine in-process e2e.
  Spec: `2026-06-14-phase5b-fanout-roster-design.md`.

- **5c — CLI multi-machine surface (parity).** `cadre ps`, `cadre attach <sessionId>`,
  reusing 5b's fan-out roster plumbing headlessly.
  Spec: `2026-06-14-phase5c-cli-fanout-design.md`.

## 4. Out of scope (Phase 5)

daemon↔daemon links (D6) · single-socket multiplex across machines (Phase 6 scaling) ·
fleet-wide bulk actions / worktree-per-agent UX (Orca-style, later) · capability-based
*routing/scheduling* of work to machines (Multica's task-board dispatch — that is a
`cadre-api` concern per §4.6, not the relay) · audit-log/role hardening (Phase 6).
