# NAT/STUN/TURN traversal spike — design

Successor to the P2P data-path spike (`2026-06-10-p2p-spike-findings.md`), which decided
**WebRTC via node-datachannel in-process** (DESIGN.md §5) but ran loopback-only. This spike
validates the remaining unknown named in §13: **ICE across real NATs**, both the direct
STUN path and the TURN relay fallback (§9).

**Posture:** throwaway spike code (TDD prototype exemption), extending the existing
`spike/p2p/` harness. The deliverable is a findings doc
(`2026-06-10-nat-traversal-spike-findings.md`) and updates to DESIGN.md §9/§13 confidence.

## Goal

Prove the chosen data path — node-datachannel daemon peer ↔ real Chrome browser — can
establish an `RTCDataChannel` across **two different real NATs** and carry the CADRE
`session.list` → `session.list.result` round-trip:

1. **Directly**, using STUN server-reflexive candidates.
2. **Via TURN**, with the browser forced to `relay`-only candidates (the §5 fallback that
   must work when direct traversal fails).

## Environment / topology

```
PC1 (Windows, behind NAT A)      public server (public IP)            PC2 (behind NAT B)
node-peer.ts ───────ws──────►  signaling shim :9999 (token-gated) ◄──ws── client.html (Chrome)
     ▲                         coturn :3478 (STUN+TURN, lt-cred)             ▲
     └───────────── ICE: srflx pair (direct) or relay pair (TURN) ──────────┘
```

- **PC1** — this Windows dev machine (daemon side, `node-peer.ts`). It is on a ZeroTier
  network; PC2 is **not**, so ICE cannot shortcut through the overlay (no candidate *pair*
  can form on it). The home/ZeroTier server is **not** used; the public-IP server is.
- **PC2** — a second PC on a different network. Runs Chrome; needs Node 22+ + the
  `spike/p2p/` directory (clone or copy). Manual runbook (see below).
- **Public server** — Linux, public IP, SSH access. Hosts **coturn** (STUN + TURN) and the
  **signaling shim** for the duration of the spike; both torn down afterward.

## Harness changes (all inside `spike/p2p/`, throwaway)

1. **`signaling.ts`** — bind `0.0.0.0` (port from `PORT` env, default 9999); require a
   shared-secret token (`?token=...` on the WS URL, value from `TOKEN` env) so the public
   endpoint is not an open relay. Reject mismatches at connect time.
2. **`client.html`** — read from query params: signaling URL, token, ICE server list
   (STUN/TURN URL + credentials), and a `relayOnly` flag that sets
   `iceTransportPolicy: "relay"`. After the channel opens, poll `pc.getStats()` and log the
   **selected candidate pair** (local/remote candidate types: `host`/`srflx`/`prflx`/
   `relay`) — this is the evidence of which path actually carried the data.
3. **`node-peer.ts`** — signaling URL/token and ICE servers from env vars; keep the
   existing `onLocalCandidate` forwarding (required across NATs, unlike loopback). Log
   node-datachannel's selected-pair info to the extent the API exposes it (fall back to
   logging all gathered local candidate types + the browser-side stats as primary
   evidence).
4. **`nat-notes.md`** (new) — running log: coturn config used, firewall/router specifics,
   candidate types observed per pass, anything surprising.

`verify-browser.mjs` stays loopback-only; across NATs the on-page log of `client.html` on
PC2 is the verifier (same observed-transcript bar as the previous spike).

## Server setup (via SSH on the public server)

- Install **coturn** (distro package). Configure: `lt-cred-mech` with a **spike-only**
  username/password, `listening-port 3478` (UDP+TCP), `min-port`/`max-port` relay range
  (e.g. 49160–49200) opened in the firewall along with 3478 and the signaling port.
- Run the signaling shim with Node (`npx tsx signaling.ts` from a copied `spike/p2p/`, or
  a single-file bundle if the server lacks Node 22 — decide on the box).
- **Teardown after the spike:** stop coturn + shim, close firewall ports, remove the
  spike credentials.

## Test matrix

Each pass must show the `session.list` round-trip in the PC2 page log **and** the logged
selected candidate pair.

| Pass | ICE config | Expected selected pair |
| --- | --- | --- |
| 1. STUN direct | `stun:<server>:3478` on both peers | `srflx`↔`srflx` (or `prflx`) — direct NAT-to-NAT |
| 2. TURN forced | `turn:<server>:3478` creds on both; `relayOnly` on the browser | `relay` on the browser side — data flows through coturn |
| 3. Contingency (only if Pass 1 fails) | NAT classification from both networks (STUN binding tests / trickle-ICE page) | Identify NAT type (e.g. symmetric) explaining the failure; record as finding |

Pass ordering: run Pass 2 even if Pass 1 succeeds — the fallback must be proven
independently, not assumed.

## Success criteria

- **Spike succeeds** if Pass 1 succeeds, or Pass 1 fails with an explained cause (Pass 3)
  **and** Pass 2 succeeds — TURN fallback working is the §5 reliability answer.
- **Both passes failing** is a major finding: the §9 connectivity model needs rethinking
  before Phase 4.
- Either way: write `2026-06-10-nat-traversal-spike-findings.md` (rubric + verbatim
  transcripts + selected-pair evidence), update DESIGN.md §9 (confidence) and §13 (close
  or re-scope the successor risk), commit.

## PC2 runbook (manual)

1. Get `spike/p2p/` onto the machine (git clone or copy).
2. `npm install` in `spike/p2p/`.
3. Open `client.html` in Chrome with query params for signaling URL + token + ICE config
   (exact URL given in the plan; an `npx serve .` fallback if `file://` + WS misbehaves).
4. Read the on-page log: round-trip reply + selected candidate pair.

## Security

- Signaling shim is token-gated; token generated for the spike and not committed.
- TURN credentials are spike-only and revoked at teardown.
- No production code or secrets touched; nothing in `packages/` changes (the §5 decision
  is *assessed*, not implemented, here — the `ClientSocket` WebRTC adapter is Phase 4
  work).

## Out of scope

- The real `packages/transport` WebRTC adapter (Phase 4 implementation).
- The Rust `webrtc-rs` peer (validated fallback; not re-tested across NATs).
- mycelium (dropped for the data path).
- Relay (cadre-relay) signaling surface design — the shim continues to stand in for it.
- IPv6 / mDNS candidate handling beyond what falls out of the runs (observations welcome,
  not goals).
