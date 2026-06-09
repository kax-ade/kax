# P2P transport feasibility spike — design

Date: 2026-06-10
Component: transport (`@cadre/transport`) / P2P data path (DESIGN.md §4.3, §5, §12)
Status: throwaway spike — the output is a decision, not shippable code.

## Problem

Phase 4 replaces the local-WebSocket data path with a peer-to-peer transport, and
DESIGN.md §11/§13 flag this as the project's **biggest technical risk** — specifically
"WebRTC in a Node daemon needs a native impl; validate early." Before committing to a
P2P stack (and before designing the Phase 0 relay's signaling surface around it), we
need evidence for *which* path to take.

§5 names two options:

- **Option A — WebRTC** (`node-datachannel` on the daemon; webview `RTCPeerConnection` on
  the client) + STUN/TURN. Default, because WebRTC is "free in the webview" and reaches
  future web/mobile clients.
- **Option B — mycelium** (a Rust E2E-encrypted IPv6 overlay) that could replace the
  whole WebRTC+STUN+TURN stack with one mesh layer.

§12 also reserves Rust for "an optional P2P sidecar (Phase 4)," so a Rust daemon-side
WebRTC peer is a legitimate third candidate.

## Goal (this spike)

Get each candidate to round-trip a **real CADRE protocol message** over a peer
connection on localhost, then compare them on a fixed rubric so Phase 4 can pick a data
path with evidence. Answer, per track: does it build/run here, does it interop with the
browser, how much friction, how does it fit the existing transport seam?

## Non-goals (deliberately deferred)

- **NAT traversal / STUN / TURN.** Localhost loopback only. The hard networking piece is
  a follow-on once a data-path candidate is chosen.
- **The real relay.** A throwaway local signaling shim stands in (see Harness).
- **E2E crypto, reconnect, multiplexing, production error handling.**
- **Wiring P2P into production `transport`/`client`.** The spike only *shapes* the Node
  peer against the `ClientSocket` interface to confirm fit; it does not modify production
  code.

## The integration seam (why this is cheap to slot in)

The transport already abstracts the socket behind `ClientSocket` / `SocketFactory`
(`packages/transport/src/client.ts`), and the wire format is plain JSON via
`encodeFrame` / `decodeClientFrame` / `decodeDaemonFrame` (`packages/transport/src/frame.ts`).
A P2P data path therefore only needs to provide a `ClientSocket`-shaped object whose
send/receive carry the same JSON frames — the protocol, daemon, and store are unaffected.
The spike validates against this shape without importing it into production.

## Common harness (built once, reused by Tracks A and B)

- **Signaling shim** (`spike/p2p/signaling.ts`, ~40 lines): a local `ws` server that
  relays SDP offer/answer + ICE candidates between exactly two connected peers. This is
  the throwaway stand-in for the relay's eventual signaling role. Mycelium (Track C) does
  its own peer discovery and bypasses this.
- **Payload test:** the client peer sends a real `ClientCommandMsg` (e.g.
  `{ type: "session.list" }`) over the data channel; the daemon peer replies with a
  `DaemonEventMsg` (e.g. `session.list.result`). Both ends encode/decode with the existing
  JSON frame codecs. Success = the decoded round-trip is observed and logged.
- **Topology:** two processes on `127.0.0.1`. The "client peer" is a plain HTML page using
  the built-in `RTCPeerConnection`, opened in a Chromium browser tab — the same engine as
  Tauri's WebView2 on Windows, so it stands in for the real webview without booting the
  Tauri shell. The "daemon peer" is the candidate under test (Track A or B).

## Tracks

### Track A — `node-datachannel` (TS daemon peer) ↔ webview

`node-datachannel` is a thin JS binding over **libdatachannel** (C++ ICE/DTLS/SCTP), so
the networking is native, not JS. This is the design's primary option. Implement the
daemon peer in `spike/p2p/node-peer.ts`, connect to the signaling shim, open a
`RTCDataChannel` to the webview peer, and run the payload test.

### Track B — Rust daemon peer ↔ webview

A standalone throwaway cargo binary in `spike/p2p/rust-peer/`. Use **`webrtc-rs`** (a
pion port with an `RTCPeerConnection`-like API → fastest to a round-trip); note
**`str0m`** (sans-IO, no native deps) as the more production-leaning alternative if
`webrtc-rs` proves heavy. Same signaling shim, same webview client, same payload — a true
A/B against Track A. A Rust toolchain already exists for the Tauri shell, so this is not a
net-new toolchain on the client machine.

### Track C — mycelium (Rust overlay) sanity check

Stand up two local mycelium nodes and confirm the E2E-encrypted overlay delivers a
message between two endpoints. Assess whether it could replace WebRTC+STUN+TURN, and
**explicitly record the browser-reach limitation** — a web/mobile client cannot natively
join a mycelium mesh, which is the §5 con that matters once non-desktop clients arrive.
Time-boxed: if standing it up balloons, the setup friction *is* the finding; document and
move on.

## Comparison rubric (the deliverable)

For each track, record:

| Dimension | What we're answering |
| --- | --- |
| Builds/runs here | Installs and runs on Windows + Node 22 / current Rust toolchain? |
| Browser interop | Does it establish a channel with the webview `RTCPeerConnection`? |
| Setup friction | Toolchain, native build, prebuilt binaries, lines of glue. |
| Latency feel | Subjective round-trip responsiveness on loopback. |
| Transport-seam fit | How cleanly the Node side maps to `ClientSocket`. |
| Recommendation | Go/no-go for this track as the Phase 4 data path. |

Written to `docs/superpowers/specs/2026-06-10-p2p-spike-findings.md`, ending with a
recommended Phase 4 data path and a verdict on whether mycelium earns a place (e.g. as a
fallback/alternative given the browser limitation).

## Testing posture

This is throwaway exploratory networking code, so the TDD prototype exemption applies. The
"proof" is the observed, logged round-trip transcript for each track, not a unit-test
suite. Production code is not touched, so no regression surface is introduced.

## Risks / open caveats

- Tracks B and C each carry real setup cost (cargo, `webrtc-rs`/mycelium runtimes), making
  this a meaningfully larger spike than a single-track one — likely the bulk of a focused
  session.
- `node-datachannel` prebuilt-binary availability for Node 22 on Windows is itself part of
  what Track A measures; if it must build from source, that friction is a recorded finding.
- mycelium's local two-node setup is the fuzziest track; it is explicitly time-boxed.

## Touched files (all throwaway)

- `spike/p2p/signaling.ts` — local SDP/ICE signaling shim.
- `spike/p2p/node-peer.ts` — Track A daemon peer.
- `spike/p2p/client.html` (+ small TS) — webview peer for Tracks A/B.
- `spike/p2p/rust-peer/` — Track B cargo binary.
- `spike/p2p/mycelium-notes.md` — Track C setup log.
- `docs/superpowers/specs/2026-06-10-p2p-spike-findings.md` — the decision record (kept).
