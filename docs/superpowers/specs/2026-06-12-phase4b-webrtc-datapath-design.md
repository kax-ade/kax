# Phase 4b — WebRTC data-channel data path

> Status: Designed · Date: 2026-06-12 · DESIGN.md §5, §12 · Phase 4 sub-phase 2 of 3.
> Overview: `2026-06-12-phase4-p2p-overview.md`. Depends on 4a (signaling + TURN).

Carry `relay.frame` envelopes over a direct, E2E-encrypted WebRTC `RTCDataChannel` between
client and daemon, established via 4a's relay signaling, with the socket.io `frame` event
as the reliability floor. `node-datachannel` in-process on Node (CLI + daemon); the native
global `RTCPeerConnection` in the webview. Both were proven against a real browser in the
P2P spike — 4b is the integration.

## 1. Identity on the direct path — bind the peer to the relay-verified user

The relay can't stamp `senderUserId` on a frame it never sees. But the **offer travels
through the relay** as a `relay.signal` (4a), which the relay *does* stamp with the
verified `senderUserId`. So the daemon learns "peerId P / this data channel belongs to user
X" at signaling time, from a relay-verified signal. **Every frame on that channel is
attributed to X**; the daemon ignores any client-set `senderUserId` inside a
data-channel frame. The channel *is* the authenticated context.

This preserves 3R's spoof-proof property end-to-end without the relay on the data path:
identity is still relay-asserted (via the stamped signal), never self-asserted in the
channel. Replies need no `targetUserId` on the WebRTC path — the daemon sends them straight
down that user's channel.

## 2. `@cadre/transport` — WebRTC peer + data path

New `src/webrtc/`, structured so the browser-safe `client-entry` never transitively imports
`node-datachannel`:

- **`webrtc/types.ts` (browser-safe).** The peer interface both backends satisfy and the
  signaling seam:

  ```ts
  export type PeerRole = "offerer" | "answerer";
  export interface RtcDataPeer {
    start(): Promise<void>;                         // offerer: createDataChannel + createOffer;
                                                    // answerer: nothing until acceptOffer
    acceptRemoteDescription(sdp: string, type: "offer" | "answer"): Promise<void>;
    addRemoteCandidate(candidate: string, sdpMid?: string): void;
    onLocalDescription(cb: (sdp: string, type: "offer" | "answer") => void): void;
    onLocalCandidate(cb: (candidate: string, sdpMid?: string) => void): void;
    onChannelOpen(cb: () => void): void;
    onChannelClose(cb: () => void): void;
    onMessage(cb: (data: string) => void): void;
    onStateChange(cb: (state: string) => void): void;
    selectedCandidatePair(): { local: string; remote: string } | undefined; // 4c telemetry
    send(data: string): void;
    close(): void;
  }
  export interface PeerOptions { role: PeerRole; iceServers: IceServer[]; relayOnly?: boolean; }
  export type PeerFactory = (opts: PeerOptions) => RtcDataPeer;

  export interface SignalingChannel {            // how a data path ships/receives relay.signal
    sendSignal(msg: SignalMessage): void;
    onSignal(cb: (msg: SignalMessage) => void): () => void;
  }
  ```

- **`webrtc/data-path.ts` (browser-safe).** `WebRTCDataPath` — pure orchestration over an
  injected `PeerFactory` + `SignalingChannel`; no WebRTC import of its own. Drives:
  - **Offerer (client):** `start()` → peer.start() → `onLocalDescription` emits
    `{type:"relay.signal", kind:"offer", peerId, machineId, relayOnly}`; `onLocalCandidate`
    emits `{kind:"ice"}`; inbound `answer` → `acceptRemoteDescription`, inbound `ice` →
    `addRemoteCandidate`. `onChannelOpen` → ready (flush a small outbound queue).
  - **Answerer (daemon):** fed an inbound `offer` (with relay-verified `senderUserId`) →
    create peer → `acceptRemoteDescription(offer)` → `onLocalDescription` emits
    `{kind:"answer", targetUserId:sender}`; candidates emit `{kind:"ice", targetUserId}`.
  - Public surface: `send(frameJson)` (queue until open), `onFrame(cb)`, `onStateChange`,
    `isOpen`, `peerId`, `userId?` (answerer), `selectedCandidatePair()`, `close()`.

- **`webrtc/node-peer.ts` (Node-only).** `createNodePeer: PeerFactory` over
  `node-datachannel`. Honors the spike's hard-won rules: a **fresh `PeerConnection` per
  peer** (single-use — never re-offer onto a spent one); **hold references** so V8 doesn't
  GC mid-gathering; convert `IceServer{urls,username,credential}` → node-datachannel's
  `iceServers` shape; map `relayOnly` → `iceTransportPolicy: "relay"`.

- **`webrtc/browser-peer.ts` (browser-safe).** `createBrowserPeer: PeerFactory` over the
  global `RTCPeerConnection` (`IceServer` already matches `RTCIceServer`; `relayOnly` →
  `iceTransportPolicy:"relay"`).

Exports: `index.ts` adds `createNodePeer`, `WebRTCDataPath`, and the types;
`client-entry.ts` adds `createBrowserPeer`, `WebRTCDataPath`, and the types — **never**
`createNodePeer`.

## 3. Client integration (`RelayTransportClient`)

- New options: `peerFactory?: PeerFactory` (omitted → WebRTC disabled, socket.io floor
  only — preserves every current test), `relayOnly?: boolean` (4c).
- On `connect()` after rooms + grants: if `peerFactory` is set, `GET /ice-servers`, build a
  `WebRTCDataPath` (offerer) with a `SignalingChannel` backed by `socket.emit/on("signal")`,
  and `start()` it. Register `dataPath.onFrame(raw => this.onFrame(raw))` (same handler as
  socket frames).
- `emitFrame(command)`: build the `RelayFrame` as today; if `dataPath?.isOpen`, send its
  JSON over the channel; otherwise `socket.emit("frame", …)`. Inbound handling is identical
  regardless of carrier (`onFrame`).
- The CLI passes `createNodePeer`; the desktop webview passes `createBrowserPeer`; both
  thread through `controller.ts` / `cli.ts`. A missing factory = today's behavior.

## 4. Daemon integration (`RelayForwarder`)

- Accept an optional `peerFactory?: PeerFactory` (the daemon composition root passes
  `createNodePeer`).
- `socket.on("signal", …)`: parse `SignalMessage` for this machine. On a `kind:"offer"`
  with a relay-verified `senderUserId`: create/replace the `WebRTCDataPath` (answerer) keyed
  by `senderUserId` (a new `peerId` for an existing user **replaces** the old path — fresh
  peer per attempt); bind its `userId` to the verified sender; wire its `SignalingChannel`
  to emit answers/candidates as `relay.signal` with `targetUserId = senderUserId`. On
  `answer`/`ice`: route to the matching path.
- `dataPath.onFrame(raw)` → the **same decrypt+dispatch** path as `onFrame` over socket,
  but with `senderUserId` supplied by the **channel binding**, not the frame. Refactor the
  inbound frame handler to take an explicit `senderUserId` (socket: relay stamp; webrtc:
  channel-bound) so both carriers share one code path.
- `sendEvent(event, userId)`: if that user's `dataPath?.isOpen`, send the `RelayFrame` JSON
  down the channel (no `targetUserId` needed); else fall back to `socket.emit("frame", …)`
  with `targetUserId` (today's 3R path). Broadcast events (no target user) still go over the
  socket scope room (presence/lifecycle reach all viewers, including socket-floor ones).

## 5. What rides the channel

The **same `RelayFrame` JSON** that rides the socket `frame` event today — scope, machineId,
sessionId, nonce, ciphertext. The data channel is reliable + ordered (default
`RTCDataChannel`). E2E secretbox under the scope key is retained inside the channel
(DESIGN.md §10: even a malicious TURN sees nothing beyond DTLS). Routing fields
(`senderUserId`/`targetUserId`) are unused on the channel — identity is the channel binding.

## 6. Testing

- **Loopback unit (the spike bar, now in CI):** two `WebRTCDataPath`s (one offerer, one
  answerer) joined by an in-memory `SignalingChannel` pair, peers from `createNodePeer`
  (real `node-datachannel`, host candidates, no ICE servers — loopback, per the spike).
  Encrypt a real `session.list` `RelayFrame` under a shared scope key, `send` it, assert it
  arrives, decrypts, and a reply round-trips the other way. Gated like other native-dep
  tests if needed, but node-datachannel installed a prebuilt binary on this Node 22 — expect
  it to run unconditionally.
- **Relay signaling-only e2e (extends `relay-e2e`):** real in-process relay + real
  `RelayForwarder` + `RelayTransportClient`, both given `createNodePeer`. Assert the
  spawn→input→event round-trip succeeds and, once the channel is open, frames flow over it
  (e.g., a counter/spy on the relay's `frame` emit shows it idle for post-open frames while
  the data path carries them).
- **Fallback test:** no `peerFactory` (or a peer whose channel never opens) → frames still
  round-trip over socket.io (the existing path), proving the floor.

## 7. Out of scope (4b)

ICE restart / reconnect (4c) · honoring `relayOnly` end-to-end + telemetry (4c — the wire
field and factory plumbing land here, the policy/telemetry there) · the Rust sidecar (§12,
not needed) · multi-machine (Phase 5).
