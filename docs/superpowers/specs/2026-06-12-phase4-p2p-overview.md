# Phase 4 — P2P transport: overview

> Status: Designed · Date: 2026-06-12 · DESIGN.md §5, §9, §11 · Depends on Phase 0
> (relay core / E2E forwarding / relay presence) and Phase 3R (machine sharing).

Phase 4 moves the **session data path off the relay** onto a direct, E2E-encrypted
WebRTC `RTCDataChannel` between client and daemon, with STUN/TURN traversal. The relay is
demoted to **signaling + TURN-credential issuance** for the data path; it keeps its
control-plane jobs (auth, registry, presence, key grants) unchanged.

Both prerequisites are de-risked by spikes (2026-06-10): WebRTC via `node-datachannel`
in-process round-tripped a real `session.list` browser↔daemon
(`2026-06-10-p2p-spike-findings.md`), and TURN fallback carried a real round-trip across
two real NATs where direct STUN failed on carrier CGNAT
(`2026-06-10-nat-traversal-spike-findings.md`). Phase 4 is the *productionization* of
those proven paths, not new feasibility work.

## 1. What changes, what doesn't

Today (Phase 0b/0c/3R) every session frame is an E2E-encrypted `relay.frame` forwarded
over the relay's socket.io `frame` event. The relay sees only ciphertext + routing
metadata. **That secrecy property is already met** — Phase 4 does not improve secrecy; it
removes the relay from the session **bandwidth/cost/centralization** path (DESIGN.md §5),
which the relay-forward model cannot.

**Unchanged:** the `relay.frame` envelope and its E2E secretbox crypto, scope keys + key
grants, `senderUserId`/`targetUserId` stamping & demux (3R), presence, registry, and the
socket.io control plane. The WebRTC data channel is a **new carrier for the exact same
`relay.frame` envelopes** — nothing inside the envelope changes.

**Changed:** when a WebRTC data channel is open between a client and the owning machine,
that pair's `relay.frame`s ride the data channel instead of the relay's `frame` event.

## 2. The reliability-floor decision (socket.io frame forwarding is retained)

The §5 ideal is "payloads never touch the relay." Phase 4 achieves that **on the WebRTC
path** (direct P2P; or via TURN when P2P fails — the §9 model). But the existing socket.io
`frame` forwarding is **retained as the ultimate fallback** when WebRTC cannot establish
at all (no ICE servers configured, both direct and TURN fail, or a peer lacks a WebRTC
impl). Rationale — this is a deliberate decision, not an oversight:

- **It does not weaken the trust model.** Both carriers move only E2E ciphertext; the relay
  never sees plaintext on either. The §10 "relay sees only ciphertext" guarantee holds
  identically. TURN *also* relays ciphertext when P2P fails — the socket.io floor is the
  same trust property one layer up (L7 through the relay vs L3/4 through coturn).
- **It preserves the test suite and the no-coturn self-host story.** Every existing relay
  test (`relay-e2e`, `share-e2e`, presence) exercises the socket.io frame path; a
  deployment without coturn still works. WebRTC becomes the optimization over an
  always-available relay floor — exactly the industry posture the NAT spike documented
  (Telegram/Tailscale treat direct P2P as an optimization over a relay floor).
- **It is never silent.** Both sides log the active data path (`direct` / `relay-turn` /
  `relay-socket`) and the selected ICE candidate pair (§4c telemetry), so operating on the
  floor is observable, not hidden.

So the data-path preference order is: **direct WebRTC → TURN-relayed WebRTC →
socket.io frame floor.** The first two are the §9 model; the third is the safety net.

## 3. Sub-phase decomposition

Mirrors the 0a/0b/0c and 3a–3e cadence: each sub-phase is independently testable and
shippable.

- **4a — Signaling + TURN provisioning (control plane).** Protocol signaling schemas
  (SDP offer/answer + ICE candidates, addressed per `(machineId, userId)` peer-pair with a
  per-connection `peerId`) and ICE-server / ephemeral-TURN-credential types. Relay gains a
  socket.io `signal` forward (pair-scoped, authorized exactly like `frame`) and a REST
  `GET /ice-servers` issuing STUN + ephemeral HMAC TURN credentials (coturn
  `use-auth-secret`). `deploy/coturn` finalized (HMAC secret, bounded relay range,
  `external-ip` docs, a commented TURN-over-TLS:443 stanza per the NAT-spike residual
  item), env wired, README updated. **No data-path change yet** — fully CI-testable.
  Spec: `2026-06-12-phase4a-signaling-turn-design.md`.

- **4b — WebRTC data-channel data path.** A `@cadre/transport` WebRTC peer abstraction
  with an **injectable peer factory** (Node uses `node-datachannel`; the webview uses the
  native global `RTCPeerConnection`, kept out of the node-only bundle via the browser-safe
  `client-entry`). A `WebRTCDataPath` drives the offer/answer/ICE exchange over the relay
  `signal` event and exposes `send`/`onFrame`/state. Integrated into `RelayTransportClient`
  (offerer) and `RelayForwarder` (answerer, **per-user**, with a fresh `RTCPeerConnection`
  per attempt — the node-datachannel single-use lesson from the NAT spike). Frames ride the
  channel when open, the socket.io floor otherwise. In-process loopback test wires two
  `node-datachannel` peers through a fake signaling channel and round-trips a real
  `relay.frame`; a fallback test proves frames still flow when the channel never opens.
  Spec: `2026-06-12-phase4b-webrtc-datapath-design.md`.

- **4c — Resilience, privacy, telemetry, housekeeping.** ICE-restart/reconnect for the
  WebRTC path (fresh peer per attempt; fall back to the floor meanwhile); a **relay-only
  IP-privacy mode** (`iceTransportPolicy: "relay"` toggle, client option + daemon-respected
  signaling flag) answering the §7/§10 "untrusted collaborators reveal IPs to each other"
  open question; selected-candidate-pair + active-data-path telemetry (NAT-spike rec).
  Housekeeping: delete `spike/p2p/` (its disposition: removed once Phase 4 planning
  begins) and update DESIGN.md §11. Spec: `2026-06-12-phase4c-resilience-privacy-design.md`.

## 4. Pre-Phase-5 follow-ups: folded in vs. left tracked

**Folded into Phase 4:**

- **TURN-over-TLS:443 for UDP-blocked networks** (NAT-spike residual) → 4a coturn config +
  4c ICE-server advertisement (commented/optional stanza with cert notes; not a feasibility
  question).
- **Automatic reconnect** (long-tracked, DESIGN.md §11) → 4c, covering both the WebRTC path
  (ICE restart) and the socket.io control/floor connection.
- **IP-privacy "relay-only" mode** (§13 open question, raised by the NAT spike) → 4c.

**Left tracked (cannot be completed headless/autonomously — environmental or live-only):**

- **IPv6 opportunistic validation** — decided (2026-06-10) to be telemetry/opportunistic,
  needs a real two-network setup; changes no architecture. 4c adds the candidate-pair
  logging that makes the eventual check a log read, but the check itself waits for hardware.
- **Live Codex interactive-approval round-trip** (tracked gap) — independent of transport;
  needs a real tool-using Codex turn against `codex-cli`, not reproducible headless.
- **NAT-classification telemetry** (skipped NAT-spike Task 6) — explicitly a nice-to-have
  diagnostic, not a prerequisite; the 4c selected-pair logging covers the operational need
  ("why did this peer end up on relay?").

## 5. Out of scope (Phase 4)

Multi-machine fan-out and daemon↔daemon links (Phase 5) · the Rust `webrtc-rs` sidecar
(validated fallback, only if the data path must leave the Node process — §12) · mycelium
(dropped for the data path) · frame signatures / per-user keys (Phase 6) · HA relay
(Phase 6 / SaaS prep).
