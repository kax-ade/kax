# Phase 4c — Resilience, IP-privacy, telemetry, housekeeping

> Status: Designed · Date: 2026-06-12 · DESIGN.md §5, §7, §9, §10, §13 · Phase 4 sub-phase
> 3 of 3. Overview: `2026-06-12-phase4-p2p-overview.md`. Depends on 4b.

The follow-ups that make the 4b data path production-grade and close the pre-Phase-5
items folded into Phase 4: reconnect, the IP-privacy "relay-only" mode, observability, and
end-of-phase cleanup.

## 1. ICE restart / reconnect for the WebRTC path

A data channel can drop (network change, ICE failure, peer restart). The path must
self-heal without losing the session:

- **Client (offerer).** On `onChannelClose`/failed state, tear the path down and
  re-establish with a **new `peerId`** (fresh peer — the node-datachannel single-use rule),
  under bounded backoff. While re-establishing, `emitFrame` uses the **socket.io floor**, so
  no frame is lost — the floor is always connected (socket.io auto-reconnects and the
  relay-client already re-joins rooms + re-fetches grants on every `connect`).
- **Daemon (answerer).** A closed path is simply dropped; the client's next offer (new
  `peerId`) rebuilds it via the existing `signal` handler. A new `peerId` for a user with an
  existing path **replaces** it (4b rule), so a reconnect never stacks peers.
- **Socket.io auto-reconnect** (long-tracked DESIGN.md §11 follow-up): confirm and document
  that the relay control connection's existing reconnect (re-join rooms, re-fetch grants,
  re-sync shares) is the floor's resilience; add a test if coverage is thin.

The preference order from the overview holds throughout: direct WebRTC → TURN WebRTC →
socket.io floor, with automatic, observable transitions.

## 2. Relay-only IP-privacy mode (§7/§10 open question)

A direct P2P pair reveals each peer's IP to the other — fine for one user's own machines,
not for mutually-untrusted collaborators (the NAT-spike + DESIGN.md §13 concern; Signal
relays non-contact calls for this reason). Phase 4c honors the `relayOnly` flag wired in
4a/4b:

- **Client:** a `relayOnly` option (surfaced as a `cadre` flag, e.g. `--relay-only`, and a
  desktop setting). When set, the offerer peer is created with `iceTransportPolicy:"relay"`
  and the offer `relay.signal` carries `relayOnly: true`.
- **Daemon:** the answerer reads the offer's `relayOnly` (and an optional machine-wide
  `CADRE_RELAY_ONLY` env/config that forces it regardless of client request); when either is
  set, its peer is created `iceTransportPolicy:"relay"` too. Both ends relay-only ⇒ only
  TURN candidates are gathered, so neither host/srflx IP is ever advertised.
- Relay-only still uses WebRTC+TURN (E2E over DTLS through coturn) — distinct from the
  socket.io floor. It is the privacy-preserving member of the §9 model, not a fourth path.

Documented as the mode for untrusted multi-human sessions; default off (own-machine and
trusted-collaborator use stays direct-preferring).

## 3. Telemetry / observability (NAT-spike recommendation)

- On channel open and on ICE state change, both sides log a structured line: the
  **selected candidate pair** (`selectedCandidatePair()` from the peer) and the **active
  data path** — `direct` (host/srflx↔host/srflx), `relay-turn` (a `relay` candidate
  selected), or `relay-socket` (channel never opened, on the floor). This answers "why did
  this peer end up on relay?" operationally (the skipped NAT-spike Task 6's purpose) and is
  the read-point for the deferred IPv6 opportunistic check (look for v6 in the selected
  pair).
- Surface the active path on the data path object (`activePath()`), so the CLI/GUI can show
  it later. Logging via the existing daemon/CLI logging conventions; no new framework.

## 4. Housekeeping

- **Delete `spike/p2p/`.** Its committed disposition: "kept until Phase 4 planning begins,
  then deleted" — Phase 4 is built; the deliverables are the two findings docs (kept). Drop
  the throwaway harness (`node-peer.ts`, `client.html`, `signaling.ts`, `rust-peer/`,
  `verify-browser.mjs`, notes) and its `package.json`/lockfile.
- **DESIGN.md:** mark Phase 4 done in §11 + the build-status header; move the resolved
  follow-ups (automatic reconnect; TURN-as-primary now implemented; IP-privacy mode now
  built) out of "open"; record the items left tracked (IPv6 opportunistic, live Codex
  approval, NAT-classification telemetry) with why they're environmental/live-only; update
  §5/§9/§13 status lines and the §4.3 relay responsibilities to reflect that signaling +
  TURN issuance are now real.
- **CLAUDE.md + deploy/README:** update the phase-status sentence and confirm the "coturn
  idle" language is gone.

## 5. Testing

- **Reconnect:** a fake peer that opens then emits `onChannelClose` → assert the client data
  path re-establishes with a new `peerId` and that `emitFrame` falls back to the socket
  floor while down (spy on `socket.emit("frame")`).
- **Relay-only:** `createNodePeer`/`createBrowserPeer` pass `iceTransportPolicy:"relay"` when
  `relayOnly` is set (assert via the injected RTCPeerConnection/node-datachannel config); the
  offer signal carries `relayOnly:true`; the daemon answerer creates a relay-only peer when
  the offer or `CADRE_RELAY_ONLY` requests it.
- **Telemetry:** on channel open, the path reports the expected `activePath()` for a
  host-pair (`direct`) vs a relay-candidate pair (`relay-turn`) vs never-open
  (`relay-socket`), and the structured log hook is invoked with the selected pair.

## 6. Out of scope (4c)

IPv6 opportunistic validation, live Codex interactive-approval verification, NAT-type
classification telemetry (all environmental/live-only — left tracked per the overview §4) ·
multi-machine fan-out (Phase 5) · frame signatures / per-user keys (Phase 6).
