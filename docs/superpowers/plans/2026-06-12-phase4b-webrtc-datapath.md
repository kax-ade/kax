# Phase 4b — WebRTC data-channel data path: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (or
> subagent-driven-development) — implement task-by-task with TDD.
>
> **Repo override (CLAUDE.md):** coding tasks dispatch to Codex via the `codex` MCP server;
> Codex edits files only — the orchestrator runs all tests/builds/commits and the two-stage
> reviews. Commits go to `main`, Conventional Commits, no AI co-author trailers.

**Goal:** Carry `relay.frame` envelopes over a WebRTC `RTCDataChannel` between client and
daemon, established via 4a's relay `signal` forwarding, with the socket.io `frame` event as
the reliability floor. Spec: `docs/superpowers/specs/2026-06-12-phase4b-webrtc-datapath-design.md`.

**Architecture:** A browser-safe `WebRTCDataPath` orchestrates offer/answer/ICE over an
injected `SignalingChannel`, driving an injected `PeerFactory` (`node-datachannel` on Node,
native `RTCPeerConnection` in the webview). `RelayTransportClient` is the offerer (one path
per connection); `RelayForwarder` is the answerer (one path per relay-verified user, fresh
peer per attempt). Identity on the channel is the **signaling-time relay stamp** — the
daemon binds the channel to the stamped `senderUserId` and ignores any in-frame sender.
Targeted traffic prefers an open channel; broadcasts stay on the socket scope rooms.

**Tech Stack:** Node 22, TypeScript, zod, socket.io, `node-datachannel` ^0.27.0 (prebuilt
binary verified on this machine in the P2P spike), vitest.

---

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `packages/transport/src/webrtc/types.ts` | Create | Browser-safe `RtcDataPeer`, `PeerOptions`, `PeerFactory`, `SignalingChannel`. |
| `packages/transport/src/webrtc/data-path.ts` | Create | `WebRTCDataPath` — pure orchestration; no WebRTC import. |
| `packages/transport/src/webrtc/data-path.test.ts` | Create | Fake-peer orchestration tests. |
| `packages/transport/src/webrtc/node-peer.ts` | Create | `createNodePeer` + `toNdcIceServers` over node-datachannel. |
| `packages/transport/src/webrtc/node-peer.test.ts` | Create | ICE-server conversion unit tests. |
| `packages/transport/src/webrtc/loopback.test.ts` | Create | Real node-datachannel loopback round-trip (the spike bar, in CI). |
| `packages/transport/src/webrtc/browser-peer.ts` | Create | `createBrowserPeer` over global `RTCPeerConnection`. |
| `packages/transport/src/webrtc/browser-peer.test.ts` | Create | Fake-global-RTCPeerConnection tests. |
| `packages/transport/src/webrtc-node-entry.ts` | Create | Node-only subpath entry (`@cadre/transport/webrtc-node`) so the native dep never loads unless asked for. |
| `packages/transport/src/index.ts` | Modify | Export `WebRTCDataPath` + webrtc types (NOT the node peer — see deviation note). |
| `packages/transport/src/client-entry.ts` | Modify | Export `WebRTCDataPath`, webrtc types, `createBrowserPeer`. |
| `packages/transport/package.json`, `tsup.config.ts`, `tsconfig.json` | Modify | Dep + new entry + `"DOM"` lib (for `RTCPeerConnection` types). |
| `packages/transport/src/relay-client.ts` (+ test) | Modify | Offerer integration: `peerFactory` option, `/ice-servers` fetch, carrier select. |
| `packages/daemon/src/forwarder.ts` (+ test) | Modify | Answerer integration: per-user paths, channel-bound identity, carrier select. |
| `packages/cli/src/cli.ts`, `packages/cli/src/daemon.ts` | Modify | Wire `createNodePeer` (lazy import, floor on failure). |
| `packages/client/src/store/controller.ts` | Modify | Wire `createBrowserPeer` when `RTCPeerConnection` exists. |
| `packages/cli/src/webrtc-e2e.test.ts` | Create | Full path over a real in-process relay: channel opens, post-open round-trip bypasses the relay. |

**Deviation from spec §2 (noted for review):** the spec says `index.ts` exports
`createNodePeer`. Instead it ships on a dedicated subpath `@cadre/transport/webrtc-node`,
consumed via a guarded dynamic `import()`. Rationale: an eager re-export would make every
`@cadre/transport` consumer load the native `node-datachannel` binding at import time — a
platform where the prebuilt binary fails would crash the whole daemon/CLI instead of
degrading to the socket floor (overview §2 explicitly lists "a peer lacks a WebRTC impl" as
a floor case).

---

## Task 1: `WebRTCDataPath` orchestration (browser-safe core)

**Files:**
- Create: `packages/transport/src/webrtc/types.ts`
- Create: `packages/transport/src/webrtc/data-path.ts`
- Create: `packages/transport/src/webrtc/data-path.test.ts`
- Modify: `packages/transport/src/index.ts`, `packages/transport/src/client-entry.ts`

- [ ] **Step 1: Create `packages/transport/src/webrtc/types.ts`** (types only, no test of its own):

```typescript
import type { IceServer, SignalMessage } from "@cadre/protocol";

export type PeerRole = "offerer" | "answerer";

/** Minimal peer surface both backends (node-datachannel / RTCPeerConnection) satisfy. */
export interface RtcDataPeer {
  /** Offerer: create the data channel (triggers offer generation). Answerer: no-op. */
  start(): Promise<void>;
  acceptRemoteDescription(sdp: string, type: "offer" | "answer"): Promise<void>;
  addRemoteCandidate(candidate: string, sdpMid?: string): void;
  onLocalDescription(cb: (sdp: string, type: "offer" | "answer") => void): void;
  onLocalCandidate(cb: (candidate: string, sdpMid?: string) => void): void;
  onChannelOpen(cb: () => void): void;
  onChannelClose(cb: () => void): void;
  onMessage(cb: (data: string) => void): void;
  onStateChange(cb: (state: string) => void): void;
  /** 4c telemetry; undefined until a pair is selected (or unsupported by the backend). */
  selectedCandidatePair(): { local: string; remote: string } | undefined;
  send(data: string): void;
  close(): void;
}

export interface PeerOptions {
  role: PeerRole;
  iceServers: IceServer[];
  /** 4c: iceTransportPolicy "relay" — only TURN candidates are gathered. */
  relayOnly?: boolean;
}

export type PeerFactory = (opts: PeerOptions) => RtcDataPeer;

/** How a data path ships/receives relay.signal messages (socket.io in prod, in-memory in tests). */
export interface SignalingChannel {
  sendSignal(msg: SignalMessage): void;
  onSignal(cb: (msg: SignalMessage) => void): () => void;
}
```

- [ ] **Step 2: Write failing tests** — `packages/transport/src/webrtc/data-path.test.ts`:

```typescript
import { describe, expect, it, vi } from "vitest";
import type { SignalMessage } from "@cadre/protocol";
import { WebRTCDataPath } from "./data-path.js";
import type { PeerOptions, RtcDataPeer, SignalingChannel } from "./types.js";

interface FakePeer extends RtcDataPeer {
  sent: string[];
  closed: boolean;
  opts: PeerOptions;
  acceptedDescriptions: { sdp: string; type: string }[];
  addedCandidates: { candidate: string; sdpMid?: string }[];
  fireLocalDescription(sdp: string, type: "offer" | "answer"): void;
  fireLocalCandidate(candidate: string, sdpMid?: string): void;
  fireOpen(): void;
  fireClose(): void;
  fireMessage(data: string): void;
}

function makeFakePeer(opts: PeerOptions): FakePeer {
  const cbs: Record<string, ((...args: never[]) => void) | undefined> = {};
  const peer: FakePeer = {
    sent: [], closed: false, opts,
    acceptedDescriptions: [], addedCandidates: [],
    start: vi.fn(async () => undefined),
    acceptRemoteDescription: async (sdp, type) => { peer.acceptedDescriptions.push({ sdp, type }); },
    addRemoteCandidate: (candidate, sdpMid) => { peer.addedCandidates.push({ candidate, sdpMid }); },
    onLocalDescription: (cb) => { cbs.desc = cb as never; },
    onLocalCandidate: (cb) => { cbs.cand = cb as never; },
    onChannelOpen: (cb) => { cbs.open = cb as never; },
    onChannelClose: (cb) => { cbs.close = cb as never; },
    onMessage: (cb) => { cbs.msg = cb as never; },
    onStateChange: (cb) => { cbs.state = cb as never; },
    selectedCandidatePair: () => undefined,
    send: (data) => peer.sent.push(data),
    close: () => { peer.closed = true; },
    fireLocalDescription: (sdp, type) => (cbs.desc as ((s: string, t: string) => void) | undefined)?.(sdp, type),
    fireLocalCandidate: (candidate, sdpMid) => (cbs.cand as ((c: string, m?: string) => void) | undefined)?.(candidate, sdpMid),
    fireOpen: () => (cbs.open as (() => void) | undefined)?.(),
    fireClose: () => (cbs.close as (() => void) | undefined)?.(),
    fireMessage: (data) => (cbs.msg as ((d: string) => void) | undefined)?.(data),
  };
  return peer;
}

function makeSignaling(): SignalingChannel & { sent: SignalMessage[]; push(msg: SignalMessage): void } {
  const handlers = new Set<(msg: SignalMessage) => void>();
  return {
    sent: [],
    sendSignal(msg) { this.sent.push(msg); },
    onSignal(cb) { handlers.add(cb); return () => handlers.delete(cb); },
    push(msg) { for (const cb of handlers) cb(msg); },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("WebRTCDataPath", () => {
  it("offerer: emits offer + ice signals with peerId/machineId, applies answer + candidates", async () => {
    const peers: FakePeer[] = [];
    const signaling = makeSignaling();
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: (opts) => { const p = makeFakePeer(opts); peers.push(p); return p; },
      signaling,
    });
    await path.start();
    expect(peers).toHaveLength(1);
    expect(peers[0]!.start).toHaveBeenCalled();

    peers[0]!.fireLocalDescription("v=0-offer", "offer");
    peers[0]!.fireLocalCandidate("candidate:1", "0");
    expect(signaling.sent).toEqual([
      { type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "offer", sdp: "v=0-offer" } },
      { type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "ice", candidate: "candidate:1", sdpMid: "0" } },
    ]);

    // ICE arriving before the answer is queued, then flushed after the answer applies
    signaling.push({ type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "ice", candidate: "candidate:early", sdpMid: "0" } });
    await settle();
    expect(peers[0]!.addedCandidates).toHaveLength(0);
    signaling.push({ type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "answer", sdp: "v=0-answer" } });
    await settle();
    expect(peers[0]!.acceptedDescriptions).toEqual([{ sdp: "v=0-answer", type: "answer" }]);
    expect(peers[0]!.addedCandidates).toEqual([{ candidate: "candidate:early", sdpMid: "0" }]);

    signaling.push({ type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "ice", candidate: "candidate:late", sdpMid: "0" } });
    await settle();
    expect(peers[0]!.addedCandidates).toHaveLength(2);
  });

  it("ignores signals for another peerId or machineId", async () => {
    const peers: FakePeer[] = [];
    const signaling = makeSignaling();
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: (opts) => { const p = makeFakePeer(opts); peers.push(p); return p; },
      signaling,
    });
    await path.start();
    signaling.push({ type: "relay.signal", machineId: "m-1", peerId: "p-other", body: { kind: "answer", sdp: "x" } });
    signaling.push({ type: "relay.signal", machineId: "m-other", peerId: "p-1", body: { kind: "answer", sdp: "x" } });
    await settle();
    expect(peers[0]!.acceptedDescriptions).toHaveLength(0);
  });

  it("queues sends until open, then flushes in order", async () => {
    const peers: FakePeer[] = [];
    const signaling = makeSignaling();
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: (opts) => { const p = makeFakePeer(opts); peers.push(p); return p; },
      signaling,
    });
    await path.start();
    expect(path.isOpen).toBe(false);
    path.send("a");
    path.send("b");
    expect(peers[0]!.sent).toHaveLength(0);
    peers[0]!.fireOpen();
    expect(path.isOpen).toBe(true);
    expect(peers[0]!.sent).toEqual(["a", "b"]);
    path.send("c");
    expect(peers[0]!.sent).toEqual(["a", "b", "c"]);
    peers[0]!.fireClose();
    expect(path.isOpen).toBe(false);
  });

  it("delivers inbound channel messages to onFrame handlers", async () => {
    const peers: FakePeer[] = [];
    const signaling = makeSignaling();
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: (opts) => { const p = makeFakePeer(opts); peers.push(p); return p; },
      signaling,
    });
    await path.start();
    const got: string[] = [];
    path.onFrame((data) => got.push(data));
    peers[0]!.fireMessage("hello");
    expect(got).toEqual(["hello"]);
  });

  it("answerer: creates the peer on the offer, stamps targetUserId on outbound signals", async () => {
    const peers: FakePeer[] = [];
    const signaling = makeSignaling();
    const path = new WebRTCDataPath({
      role: "answerer", machineId: "m-1", peerId: "p-1", iceServers: [], userId: "u-1",
      relayOnly: true,
      peerFactory: (opts) => { const p = makeFakePeer(opts); peers.push(p); return p; },
      signaling,
    });
    await path.start();
    expect(peers).toHaveLength(0); // lazy: no peer until the offer
    signaling.push({ type: "relay.signal", machineId: "m-1", peerId: "p-1", senderUserId: "u-1", body: { kind: "offer", sdp: "v=0-offer" } });
    await settle();
    expect(peers).toHaveLength(1);
    expect(peers[0]!.opts.role).toBe("answerer");
    expect(peers[0]!.opts.relayOnly).toBe(true);
    expect(peers[0]!.acceptedDescriptions).toEqual([{ sdp: "v=0-offer", type: "offer" }]);
    expect(path.userId).toBe("u-1");

    peers[0]!.fireLocalDescription("v=0-answer", "answer");
    expect(signaling.sent).toEqual([
      { type: "relay.signal", machineId: "m-1", peerId: "p-1", targetUserId: "u-1", relayOnly: true, body: { kind: "answer", sdp: "v=0-answer" } },
    ]);
  });

  it("close() closes the peer and stops listening to signals", async () => {
    const peers: FakePeer[] = [];
    const signaling = makeSignaling();
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: (opts) => { const p = makeFakePeer(opts); peers.push(p); return p; },
      signaling,
    });
    await path.start();
    peers[0]!.fireOpen();
    path.close();
    expect(peers[0]!.closed).toBe(true);
    expect(path.isOpen).toBe(false);
    signaling.push({ type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "answer", sdp: "x" } });
    await settle();
    expect(peers[0]!.acceptedDescriptions).toHaveLength(0);
  });
});
```

- [ ] **Step 3: Run to verify failure** — `pnpm --filter @cadre/transport test` → FAIL (module missing).

- [ ] **Step 4: Implement** — `packages/transport/src/webrtc/data-path.ts`:

```typescript
import type { IceServer, SignalBody, SignalMessage } from "@cadre/protocol";
import type { PeerFactory, PeerRole, RtcDataPeer, SignalingChannel } from "./types.js";

export interface WebRTCDataPathOptions {
  role: PeerRole;
  machineId: string;
  /** Per-connection id chosen by the offerer; both ends filter signals by it. */
  peerId: string;
  iceServers: IceServer[];
  relayOnly?: boolean;
  peerFactory: PeerFactory;
  signaling: SignalingChannel;
  /** Answerer only: the relay-verified offerer. Stamped onto outbound signals
   *  (targetUserId) and bound to every frame received on this channel. */
  userId?: string;
}

const MAX_QUEUE = 256;

/** Drives one offer/answer/ICE exchange and exposes the resulting data channel.
 *  Single-use: a failed/closed path is replaced, never restarted (node-datachannel rule). */
export class WebRTCDataPath {
  private peer?: RtcDataPeer;
  private open = false;
  private closed = false;
  private remoteDescribed = false;
  private readonly pendingCandidates: { candidate: string; sdpMid?: string }[] = [];
  private readonly queue: string[] = [];
  private readonly frameHandlers = new Set<(data: string) => void>();
  private readonly stateHandlers = new Set<(state: string) => void>();
  private unsubscribeSignals?: () => void;

  constructor(private readonly options: WebRTCDataPathOptions) {}

  get peerId(): string { return this.options.peerId; }
  get userId(): string | undefined { return this.options.userId; }
  get isOpen(): boolean { return this.open; }

  async start(): Promise<void> {
    this.unsubscribeSignals = this.options.signaling.onSignal((msg) => void this.handleSignal(msg));
    if (this.options.role === "offerer") {
      await this.createPeer().start();
    }
    // answerer: the peer is created when the offer arrives
  }

  /** Queue until the channel opens; the owner falls back to the socket floor when !isOpen. */
  send(data: string): void {
    const peer = this.peer;
    if (this.open && peer) { peer.send(data); return; }
    if (this.queue.length < MAX_QUEUE) this.queue.push(data);
  }

  onFrame(cb: (data: string) => void): () => void {
    this.frameHandlers.add(cb);
    return () => this.frameHandlers.delete(cb);
  }

  onStateChange(cb: (state: string) => void): () => void {
    this.stateHandlers.add(cb);
    return () => this.stateHandlers.delete(cb);
  }

  selectedCandidatePair(): { local: string; remote: string } | undefined {
    return this.peer?.selectedCandidatePair();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.unsubscribeSignals?.();
    this.peer?.close();
  }

  private createPeer(): RtcDataPeer {
    const peer = this.options.peerFactory({
      role: this.options.role,
      iceServers: this.options.iceServers,
      relayOnly: this.options.relayOnly,
    });
    this.peer = peer;
    peer.onLocalDescription((sdp, type) => this.emitSignal({ kind: type, sdp }));
    peer.onLocalCandidate((candidate, sdpMid) => this.emitSignal({ kind: "ice", candidate, sdpMid }));
    peer.onChannelOpen(() => {
      if (this.open || this.closed) return;
      this.open = true;
      for (const data of this.queue.splice(0)) peer.send(data);
      this.emitState("open");
    });
    peer.onChannelClose(() => {
      if (!this.open) return;
      this.open = false;
      this.emitState("closed");
    });
    peer.onMessage((data) => { for (const cb of this.frameHandlers) cb(data); });
    peer.onStateChange((state) => this.emitState(state));
    return peer;
  }

  private emitSignal(body: SignalBody): void {
    const { machineId, peerId, role, userId, relayOnly } = this.options;
    this.options.signaling.sendSignal({
      type: "relay.signal", machineId, peerId,
      ...(role === "answerer" && userId ? { targetUserId: userId } : {}),
      ...(relayOnly ? { relayOnly: true } : {}),
      body,
    });
  }

  private emitState(state: string): void {
    for (const cb of this.stateHandlers) cb(state);
  }

  private async handleSignal(msg: SignalMessage): Promise<void> {
    if (this.closed) return;
    if (msg.machineId !== this.options.machineId || msg.peerId !== this.options.peerId) return;
    const body = msg.body;
    if (body.kind === "offer") {
      if (this.options.role !== "answerer" || this.peer) return; // single-use: a re-offer means a new path
      const peer = this.createPeer();
      await peer.start();
      await peer.acceptRemoteDescription(body.sdp, "offer");
      this.remoteDescribed = true;
      this.flushCandidates();
      return;
    }
    if (body.kind === "answer") {
      if (this.options.role !== "offerer" || !this.peer || this.remoteDescribed) return;
      await this.peer.acceptRemoteDescription(body.sdp, "answer");
      this.remoteDescribed = true;
      this.flushCandidates();
      return;
    }
    if (body.candidate === "") return; // end-of-candidates: nothing to apply
    if (!this.peer || !this.remoteDescribed) {
      this.pendingCandidates.push({ candidate: body.candidate, sdpMid: body.sdpMid });
      return;
    }
    this.peer.addRemoteCandidate(body.candidate, body.sdpMid);
  }

  private flushCandidates(): void {
    const peer = this.peer;
    if (!peer) return;
    for (const { candidate, sdpMid } of this.pendingCandidates.splice(0)) {
      peer.addRemoteCandidate(candidate, sdpMid);
    }
  }
}
```

- [ ] **Step 5: Export** — `packages/transport/src/index.ts`, append:

```typescript
export { WebRTCDataPath, type WebRTCDataPathOptions } from "./webrtc/data-path.js";
export type { PeerFactory, PeerOptions, PeerRole, RtcDataPeer, SignalingChannel } from "./webrtc/types.js";
```

`packages/transport/src/client-entry.ts`, append the same two lines.

- [ ] **Step 6: Verify pass** — `pnpm --filter @cadre/transport test && pnpm --filter @cadre/transport typecheck` → PASS.

- [ ] **Step 7: Commit** — `feat(transport): WebRTC data-path orchestration over relay signaling`

---

## Task 2: Node peer (`node-datachannel`) + loopback round-trip

**Files:**
- Create: `packages/transport/src/webrtc/node-peer.ts`, `packages/transport/src/webrtc/node-peer.test.ts`, `packages/transport/src/webrtc/loopback.test.ts`, `packages/transport/src/webrtc-node-entry.ts`
- Modify: `packages/transport/package.json`, `packages/transport/tsup.config.ts`

- [ ] **Step 1: Add the dependency** — in `packages/transport/package.json` `dependencies`, add
  `"node-datachannel": "^0.27.0"`; add to `exports`:

```json
"./webrtc-node": { "types": "./dist/webrtc-node-entry.d.ts", "import": "./dist/webrtc-node-entry.js" }
```

In `tsup.config.ts` set `entry: ["src/index.ts", "src/client-entry.ts", "src/webrtc-node-entry.ts"]`.
Run `pnpm install` (workspace root).

- [ ] **Step 2: Write failing unit tests** — `packages/transport/src/webrtc/node-peer.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import { toNdcIceServers } from "./node-peer.js";

describe("toNdcIceServers", () => {
  it("passes STUN urls through as strings", () => {
    expect(toNdcIceServers([{ urls: ["stun:relay.example:3478"] }])).toEqual(["stun:relay.example:3478"]);
  });

  it("converts TURN urls to credentialed objects (colon-safe usernames)", () => {
    const servers = [{ urls: ["turn:relay.example:3478"], username: "1700000000:u-1", credential: "c2VjcmV0" }];
    expect(toNdcIceServers(servers)).toEqual([
      { hostname: "relay.example", port: 3478, username: "1700000000:u-1", password: "c2VjcmV0", relayType: "TurnUdp" },
    ]);
  });

  it("maps turns: to TurnTls and ?transport=tcp to TurnTcp", () => {
    const servers = [{ urls: ["turns:relay.example:5349", "turn:relay.example:3478?transport=tcp"], username: "u", credential: "p" }];
    expect(toNdcIceServers(servers)).toEqual([
      { hostname: "relay.example", port: 5349, username: "u", password: "p", relayType: "TurnTls" },
      { hostname: "relay.example", port: 3478, username: "u", password: "p", relayType: "TurnTcp" },
    ]);
  });

  it("skips TURN urls without credentials and unparseable urls", () => {
    expect(toNdcIceServers([{ urls: ["turn:relay.example:3478"] }, { urls: ["not-a-url"] }])).toEqual([]);
  });
});
```

- [ ] **Step 3: Verify failure** — `pnpm --filter @cadre/transport test` → FAIL (module missing).

- [ ] **Step 4: Implement** — `packages/transport/src/webrtc/node-peer.ts`:

```typescript
import nodeDataChannel from "node-datachannel";
import type { IceServer } from "@cadre/protocol";
import type { PeerFactory, PeerOptions, RtcDataPeer } from "./types.js";

type NdcIceServer =
  | string
  | { hostname: string; port: number; username?: string; password?: string; relayType?: "TurnUdp" | "TurnTcp" | "TurnTls" };

/** Convert protocol IceServer (RTCIceServer shape) to node-datachannel's config shape.
 *  TURN uses the object form: coturn usernames contain ":" (expiry:principal), which the
 *  "turn:user:pass@host" string form cannot carry unambiguously. */
export function toNdcIceServers(servers: IceServer[]): NdcIceServer[] {
  const out: NdcIceServer[] = [];
  for (const server of servers) {
    for (const url of server.urls) {
      const match = /^(stun|stuns|turn|turns):([^:?/]+)(?::(\d+))?(\?transport=(udp|tcp))?$/.exec(url);
      if (!match) continue;
      const [, scheme, hostname, port, , transport] = match;
      if (scheme === "stun" || scheme === "stuns") {
        out.push(`stun:${hostname}:${port ?? "3478"}`);
        continue;
      }
      if (!server.username || !server.credential) continue; // TURN without creds is unusable
      out.push({
        hostname: hostname!,
        port: Number(port ?? (scheme === "turns" ? "5349" : "3478")),
        username: server.username,
        password: server.credential,
        relayType: scheme === "turns" ? "TurnTls" : transport === "tcp" ? "TurnTcp" : "TurnUdp",
      });
    }
  }
  return out;
}

/** node-datachannel-backed peer. Fresh PeerConnection per peer (single-use — never
 *  re-offer onto a spent one); pc/dc references are held by the returned closure so V8
 *  can't GC them mid-gathering (both are P2P-spike lessons). */
export const createNodePeer: PeerFactory = (opts: PeerOptions): RtcDataPeer => {
  const pc = new nodeDataChannel.PeerConnection(`cadre-${opts.role}`, {
    iceServers: toNdcIceServers(opts.iceServers) as never,
    ...(opts.relayOnly ? { iceTransportPolicy: "relay" as const } : {}),
  });
  let channel: ReturnType<typeof pc.createDataChannel> | undefined;
  let opened = false;
  let descCb: ((sdp: string, type: "offer" | "answer") => void) | undefined;
  let candCb: ((candidate: string, sdpMid?: string) => void) | undefined;
  let openCb: (() => void) | undefined;
  let closeCb: (() => void) | undefined;
  let msgCb: ((data: string) => void) | undefined;
  let stateCb: ((state: string) => void) | undefined;

  const fireOpen = () => {
    if (opened) return;
    opened = true;
    openCb?.();
  };
  const wireChannel = (dc: NonNullable<typeof channel>) => {
    channel = dc;
    dc.onOpen(() => fireOpen());
    dc.onClosed(() => closeCb?.());
    dc.onMessage((msg) => msgCb?.(String(msg)));
    // Received channels (answerer) may already be open when onDataChannel fires.
    if (dc.isOpen()) queueMicrotask(fireOpen);
  };

  pc.onLocalDescription((sdp, type) => descCb?.(sdp, type as "offer" | "answer"));
  pc.onLocalCandidate((candidate, mid) => candCb?.(candidate, mid));
  pc.onStateChange((state) => stateCb?.(String(state)));
  pc.onDataChannel((dc) => wireChannel(dc));

  return {
    async start() {
      if (opts.role === "offerer") wireChannel(pc.createDataChannel("cadre"));
    },
    async acceptRemoteDescription(sdp, type) {
      pc.setRemoteDescription(sdp, type as never);
    },
    addRemoteCandidate(candidate, sdpMid) {
      pc.addRemoteCandidate(candidate, sdpMid ?? "0");
    },
    onLocalDescription(cb) { descCb = cb; },
    onLocalCandidate(cb) { candCb = cb; },
    onChannelOpen(cb) { openCb = cb; },
    onChannelClose(cb) { closeCb = cb; },
    onMessage(cb) { msgCb = cb; },
    onStateChange(cb) { stateCb = cb; },
    selectedCandidatePair() {
      const anyPc = pc as unknown as { getSelectedCandidatePair?: () => { local?: unknown; remote?: unknown } | null };
      const pair = anyPc.getSelectedCandidatePair?.();
      if (!pair?.local || !pair.remote) return undefined;
      const text = (c: unknown) =>
        typeof c === "string" ? c : ((c as { candidate?: string }).candidate ?? JSON.stringify(c));
      return { local: text(pair.local), remote: text(pair.remote) };
    },
    send(data) {
      if (!channel) throw new Error("data channel not open");
      channel.sendMessage(data);
    },
    close() {
      try { channel?.close(); } catch { /* already closed */ }
      try { pc.close(); } catch { /* already closed */ }
    },
  };
};
```

If the installed node-datachannel's typings differ (callback arg types, `isOpen`,
config fields), adapt the casts minimally — the runtime API above is what the P2P spike
validated on 0.27.0.

- [ ] **Step 5: Create the subpath entry** — `packages/transport/src/webrtc-node-entry.ts`:

```typescript
// Node-only entry: importing this loads the node-datachannel native binding.
// Kept off ./index.js so consumers degrade to the socket floor when the binding is absent.
export { createNodePeer, toNdcIceServers } from "./webrtc/node-peer.js";
```

- [ ] **Step 6: Verify unit tests pass** — `pnpm --filter @cadre/transport test` → node-peer.test PASS.

- [ ] **Step 7: Write the loopback test** — `packages/transport/src/webrtc/loopback.test.ts` (the
  spike bar, now in CI — real node-datachannel peers, host candidates, no ICE servers):

```typescript
import { afterAll, describe, expect, it, vi } from "vitest";
import nodeDataChannel from "node-datachannel";
import { generateSymmetricKey, secretboxOpen, secretboxSeal } from "@cadre/crypto";
import type { SignalMessage } from "@cadre/protocol";
import { WebRTCDataPath } from "./data-path.js";
import { createNodePeer } from "./node-peer.js";
import type { SignalingChannel } from "./types.js";

function signalingPair(): [SignalingChannel, SignalingChannel] {
  const handlersA = new Set<(msg: SignalMessage) => void>();
  const handlersB = new Set<(msg: SignalMessage) => void>();
  return [
    {
      sendSignal: (msg) => queueMicrotask(() => { for (const cb of handlersB) cb(msg); }),
      onSignal: (cb) => { handlersA.add(cb); return () => handlersA.delete(cb); },
    },
    {
      sendSignal: (msg) => queueMicrotask(() => { for (const cb of handlersA) cb(msg); }),
      onSignal: (cb) => { handlersB.add(cb); return () => handlersB.delete(cb); },
    },
  ];
}

describe("WebRTC loopback (real node-datachannel)", () => {
  afterAll(() => {
    nodeDataChannel.cleanup();
  });

  it("round-trips an encrypted relay.frame over a real data channel", async () => {
    const key = generateSymmetricKey();
    const [clientSignaling, daemonSignaling] = signalingPair();

    const offerer = new WebRTCDataPath({
      role: "offerer", machineId: "m-loop", peerId: "p-loop", iceServers: [],
      peerFactory: createNodePeer, signaling: clientSignaling,
    });
    const answerer = new WebRTCDataPath({
      role: "answerer", machineId: "m-loop", peerId: "p-loop", iceServers: [], userId: "u-1",
      peerFactory: createNodePeer, signaling: daemonSignaling,
    });

    const replies: string[] = [];
    offerer.onFrame((data) => replies.push(data));
    answerer.onFrame((data) => {
      const frame = JSON.parse(data) as { nonce: string; ciphertext: string };
      const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
      expect(plain).not.toBeNull();
      expect(JSON.parse(plain!)).toEqual({ type: "session.list" });
      const sealed = secretboxSeal(JSON.stringify({ type: "session.list.result", sessions: [] }), key);
      answerer.send(JSON.stringify({
        type: "relay.frame", scope: "machine", machineId: "m-loop",
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      }));
    });

    try {
      await answerer.start();
      await offerer.start();
      await vi.waitFor(() => expect(offerer.isOpen && answerer.isOpen).toBe(true), { timeout: 15_000 });

      const sealed = secretboxSeal(JSON.stringify({ type: "session.list" }), key);
      offerer.send(JSON.stringify({
        type: "relay.frame", scope: "machine", machineId: "m-loop",
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      }));

      await vi.waitFor(() => expect(replies).toHaveLength(1), { timeout: 10_000 });
      const reply = JSON.parse(replies[0]!) as { nonce: string; ciphertext: string };
      const plain = secretboxOpen({ nonce: reply.nonce, ciphertext: reply.ciphertext }, key);
      expect(JSON.parse(plain!)).toEqual({ type: "session.list.result", sessions: [] });
    } finally {
      offerer.close();
      answerer.close();
    }
  }, 30_000);
});
```

- [ ] **Step 8: Verify pass** — `pnpm --filter @cadre/transport test` → ALL PASS (loopback
  included — node-datachannel ships a prebuilt binary for this Windows/Node 22 box, per the
  spike). Then `pnpm --filter @cadre/transport build && pnpm --filter @cadre/transport typecheck`.
  Check the browser bundle stays clean: `grep -c "node-datachannel" packages/transport/dist/client-entry.js`
  → expect `0` (grep exits 1).

- [ ] **Step 9: Commit** — `feat(transport): node-datachannel peer factory + CI loopback round-trip`

---

## Task 3: Browser peer (`RTCPeerConnection`)

**Files:**
- Create: `packages/transport/src/webrtc/browser-peer.ts`, `packages/transport/src/webrtc/browser-peer.test.ts`
- Modify: `packages/transport/tsconfig.json`, `packages/transport/src/client-entry.ts`

- [ ] **Step 1: DOM types** — in `packages/transport/tsconfig.json` set
  `"lib": ["ES2022", "DOM"]` inside `compilerOptions` (the base config has no DOM; the
  browser peer needs `RTCPeerConnection` types; `skipLibCheck` keeps node/DOM coexistence quiet).

- [ ] **Step 2: Write failing tests** — `packages/transport/src/webrtc/browser-peer.test.ts`
  (fake global `RTCPeerConnection` — no browser in CI):

```typescript
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserPeer } from "./browser-peer.js";

class FakeDataChannel {
  readyState = "connecting";
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = "closed"; }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  config: unknown;
  channels: FakeDataChannel[] = [];
  remoteDescriptions: { type: string; sdp: string }[] = [];
  addedCandidates: unknown[] = [];
  localDescription: { type: string; sdp: string } | null = null;
  onicecandidate: ((ev: { candidate: { candidate: string; sdpMid: string | null } | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: { channel: FakeDataChannel }) => void) | null = null;
  connectionState = "new";
  sctp = null;
  constructor(config: unknown) { this.config = config; FakeRTCPeerConnection.instances.push(this); }
  createDataChannel(_label: string) { const dc = new FakeDataChannel(); this.channels.push(dc); return dc; }
  async createOffer() { return { type: "offer" as const, sdp: "v=0-offer" }; }
  async createAnswer() { return { type: "answer" as const, sdp: "v=0-answer" }; }
  async setLocalDescription(desc: { type: string; sdp: string }) { this.localDescription = desc; }
  async setRemoteDescription(desc: { type: string; sdp: string }) { this.remoteDescriptions.push(desc); }
  async addIceCandidate(candidate: unknown) { this.addedCandidates.push(candidate); }
  close() { this.connectionState = "closed"; }
}

describe("createBrowserPeer", () => {
  afterEach(() => {
    FakeRTCPeerConnection.instances = [];
    vi.unstubAllGlobals();
  });

  function stub() {
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
  }

  it("offerer: creates a channel, emits the offer, applies the answer", async () => {
    stub();
    const peer = createBrowserPeer({ role: "offerer", iceServers: [{ urls: ["stun:s:3478"] }] });
    const pc = FakeRTCPeerConnection.instances[0]!;
    expect(pc.config).toEqual({ iceServers: [{ urls: ["stun:s:3478"] }] });

    const descs: { sdp: string; type: string }[] = [];
    peer.onLocalDescription((sdp, type) => descs.push({ sdp, type }));
    await peer.start();
    expect(pc.channels).toHaveLength(1);
    expect(descs).toEqual([{ sdp: "v=0-offer", type: "offer" }]);
    expect(pc.localDescription).toEqual({ type: "offer", sdp: "v=0-offer" });

    await peer.acceptRemoteDescription("v=0-answer", "answer");
    expect(pc.remoteDescriptions).toEqual([{ type: "answer", sdp: "v=0-answer" }]);
    expect(descs).toHaveLength(1); // no answer generated for an inbound answer
  });

  it("answerer: answers an inbound offer", async () => {
    stub();
    const peer = createBrowserPeer({ role: "answerer", iceServers: [] });
    const pc = FakeRTCPeerConnection.instances[0]!;
    const descs: { sdp: string; type: string }[] = [];
    peer.onLocalDescription((sdp, type) => descs.push({ sdp, type }));
    await peer.start();
    expect(pc.channels).toHaveLength(0);
    await peer.acceptRemoteDescription("v=0-offer", "offer");
    expect(pc.remoteDescriptions).toEqual([{ type: "offer", sdp: "v=0-offer" }]);
    expect(descs).toEqual([{ sdp: "v=0-answer", type: "answer" }]);
  });

  it("relays candidates/open/message/close through the peer surface", async () => {
    stub();
    const peer = createBrowserPeer({ role: "offerer", iceServers: [] });
    const pc = FakeRTCPeerConnection.instances[0]!;
    const candidates: { candidate: string; sdpMid?: string }[] = [];
    const messages: string[] = [];
    let opens = 0;
    let closes = 0;
    peer.onLocalCandidate((candidate, sdpMid) => candidates.push({ candidate, sdpMid }));
    peer.onChannelOpen(() => { opens += 1; });
    peer.onChannelClose(() => { closes += 1; });
    peer.onMessage((data) => messages.push(data));
    await peer.start();

    pc.onicecandidate?.({ candidate: { candidate: "candidate:1", sdpMid: "0" } });
    pc.onicecandidate?.({ candidate: null }); // end-of-candidates: dropped
    expect(candidates).toEqual([{ candidate: "candidate:1", sdpMid: "0" }]);

    const dc = pc.channels[0]!;
    dc.onopen?.();
    dc.onopen?.(); // double-fire guarded
    expect(opens).toBe(1);
    dc.onmessage?.({ data: "payload" });
    expect(messages).toEqual(["payload"]);
    peer.send("out");
    expect(dc.sent).toEqual(["out"]);
    dc.onclose?.();
    expect(closes).toBe(1);

    peer.addRemoteCandidate("candidate:2", "0");
    await Promise.resolve();
    expect(pc.addedCandidates).toEqual([{ candidate: "candidate:2", sdpMid: "0" }]);
  });

  it("relayOnly maps to iceTransportPolicy relay", () => {
    stub();
    createBrowserPeer({ role: "offerer", iceServers: [], relayOnly: true });
    expect((FakeRTCPeerConnection.instances[0]!.config as { iceTransportPolicy?: string }).iceTransportPolicy).toBe("relay");
  });
});
```

- [ ] **Step 3: Verify failure** — `pnpm --filter @cadre/transport test` → FAIL.

- [ ] **Step 4: Implement** — `packages/transport/src/webrtc/browser-peer.ts`:

```typescript
import type { PeerFactory, PeerOptions, RtcDataPeer } from "./types.js";

/** Native-RTCPeerConnection-backed peer for the webview/browser side.
 *  IceServer already matches RTCIceServer; relayOnly -> iceTransportPolicy "relay". */
export const createBrowserPeer: PeerFactory = (opts: PeerOptions): RtcDataPeer => {
  const pc = new RTCPeerConnection({
    iceServers: opts.iceServers,
    ...(opts.relayOnly ? { iceTransportPolicy: "relay" as const } : {}),
  });
  let channel: RTCDataChannel | undefined;
  let opened = false;
  let descCb: ((sdp: string, type: "offer" | "answer") => void) | undefined;
  let candCb: ((candidate: string, sdpMid?: string) => void) | undefined;
  let openCb: (() => void) | undefined;
  let closeCb: (() => void) | undefined;
  let msgCb: ((data: string) => void) | undefined;
  let stateCb: ((state: string) => void) | undefined;

  const fireOpen = () => {
    if (opened) return;
    opened = true;
    openCb?.();
  };
  const wireChannel = (dc: RTCDataChannel) => {
    channel = dc;
    dc.onopen = () => fireOpen();
    dc.onclose = () => closeCb?.();
    dc.onmessage = (ev) => msgCb?.(String(ev.data));
    if (dc.readyState === "open") fireOpen();
  };

  pc.onicecandidate = (ev) => {
    // null / "" = end-of-candidates; trickle works without forwarding it
    if (ev.candidate?.candidate) candCb?.(ev.candidate.candidate, ev.candidate.sdpMid ?? undefined);
  };
  pc.onconnectionstatechange = () => stateCb?.(pc.connectionState);
  pc.ondatachannel = (ev) => wireChannel(ev.channel);

  return {
    async start() {
      if (opts.role !== "offerer") return;
      wireChannel(pc.createDataChannel("cadre"));
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      descCb?.(offer.sdp ?? "", "offer");
    },
    async acceptRemoteDescription(sdp, type) {
      await pc.setRemoteDescription({ type, sdp });
      if (type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        descCb?.(answer.sdp ?? "", "answer");
      }
    },
    addRemoteCandidate(candidate, sdpMid) {
      void pc.addIceCandidate({ candidate, sdpMid: sdpMid ?? "0" }).catch(() => undefined);
    },
    onLocalDescription(cb) { descCb = cb; },
    onLocalCandidate(cb) { candCb = cb; },
    onChannelOpen(cb) { openCb = cb; },
    onChannelClose(cb) { closeCb = cb; },
    onMessage(cb) { msgCb = cb; },
    onStateChange(cb) { stateCb = cb; },
    selectedCandidatePair() {
      const ice = pc.sctp?.transport?.iceTransport as
        | (RTCIceTransport & { getSelectedCandidatePair?: () => { local?: RTCIceCandidate | null; remote?: RTCIceCandidate | null } | null })
        | undefined;
      const pair = ice?.getSelectedCandidatePair?.();
      if (!pair?.local || !pair.remote) return undefined;
      return { local: pair.local.candidate, remote: pair.remote.candidate };
    },
    send(data) {
      if (!channel) throw new Error("data channel not open");
      channel.send(data);
    },
    close() {
      try { channel?.close(); } catch { /* already closed */ }
      try { pc.close(); } catch { /* already closed */ }
    },
  };
};
```

- [ ] **Step 5: Export** — `packages/transport/src/client-entry.ts`, append:

```typescript
export { createBrowserPeer } from "./webrtc/browser-peer.js";
```

(Do NOT add it to `index.ts` — it's harmless there, but the browser peer is the
client-entry's concern; keep the entries' responsibilities distinct.)

- [ ] **Step 6: Verify pass** — `pnpm --filter @cadre/transport test && pnpm --filter @cadre/transport typecheck && pnpm --filter @cadre/transport build` → PASS.

- [ ] **Step 7: Commit** — `feat(transport): browser RTCPeerConnection peer factory`

---

## Task 4: `RelayTransportClient` — offerer integration

**Files:**
- Modify: `packages/transport/src/relay-client.ts`
- Modify: `packages/transport/src/relay-client.test.ts`

- [ ] **Step 1: Write failing tests** — append to `describe("RelayTransportClient", …)` in
  `packages/transport/src/relay-client.test.ts`. First extend the harness `fetchImpl` with an
  `/ice-servers` handler (add this branch before the final `throw`):

```typescript
    if (url.endsWith("/ice-servers")) return { ok: true, json: async () => ({ iceServers: [{ urls: ["stun:s:3478"] }], ttlSeconds: 3600 }) };
```

  Also capture signals server-side — in the harness `io.on("connection", …)` block add:

```typescript
      socket.on("signal", (msg) => uplink.signals.push(msg));
```

  and extend the `uplink` shape/init to `{ frames: [], joins: [], signals: [] }` (update its
  type annotation accordingly). Reuse the Task 1 fake-peer idea inline (the test file builds
  its own minimal controllable peer):

```typescript
  function makeControllablePeer() {
    const cbs: { desc?: (sdp: string, type: "offer" | "answer") => void; open?: () => void; close?: () => void; msg?: (data: string) => void } = {};
    const peer = {
      sent: [] as string[],
      opts: undefined as unknown,
      start: async () => undefined,
      acceptRemoteDescription: async () => undefined,
      addRemoteCandidate: () => undefined,
      onLocalDescription: (cb: (sdp: string, type: "offer" | "answer") => void) => { cbs.desc = cb; },
      onLocalCandidate: () => undefined,
      onChannelOpen: (cb: () => void) => { cbs.open = cb; },
      onChannelClose: (cb: () => void) => { cbs.close = cb; },
      onMessage: (cb: (data: string) => void) => { cbs.msg = cb; },
      onStateChange: () => undefined,
      selectedCandidatePair: () => undefined,
      send: (data: string) => { peer.sent.push(data); },
      close: () => undefined,
      fireOffer: () => cbs.desc?.("v=0-offer", "offer"),
      fireOpen: () => cbs.open?.(),
      fireClose: () => cbs.close?.(),
      fireMessage: (data: string) => cbs.msg?.(data),
    };
    return peer;
  }

  it("sends the offer signal and prefers the open data channel for frames", async () => {
    const peer = makeControllablePeer();
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: (opts) => { peer.opts = opts; return peer; },
    });
    await client.connect();
    peer.fireOffer();
    await vi.waitFor(() => expect(uplink.signals).toHaveLength(1));
    const offer = uplink.signals[0] as { machineId: string; peerId: string; body: { kind: string; sdp: string } };
    expect(offer.machineId).toBe(MACHINE_ID);
    expect(offer.peerId).not.toBe("");
    expect(offer.body).toEqual({ kind: "offer", sdp: "v=0-offer" });
    expect((peer.opts as { iceServers: unknown }).iceServers).toEqual([{ urls: ["stun:s:3478"] }]);

    // floor before open
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(1));
    expect(peer.sent).toHaveLength(0);

    // channel after open
    peer.fireOpen();
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(peer.sent).toHaveLength(1));
    expect(uplink.frames).toHaveLength(1); // unchanged
    const frame = JSON.parse(peer.sent[0]!) as { scope: string; nonce: string; ciphertext: string };
    expect(frame.scope).toBe("machine");
    expect(JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!)).toEqual({ type: "session.list" });

    // back to the floor after close
    peer.fireClose();
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames).toHaveLength(2));
    expect(peer.sent).toHaveLength(1);
  });

  it("delivers inbound channel frames through onEvent like socket frames", async () => {
    const peer = makeControllablePeer();
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => peer,
    });
    await client.connect();
    peer.fireOpen();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const sealed = secretboxSeal(JSON.stringify({ type: "session.list.result", sessions: [] }), machineKey);
    peer.fireMessage(JSON.stringify({
      type: "relay.frame", scope: "machine", machineId: MACHINE_ID,
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    }));
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ type: "session.list.result", sessions: [] });
  });
```

  (`secretboxSeal` is already imported in this file; `secretboxOpen` too.)

- [ ] **Step 2: Verify failure** — `pnpm --filter @cadre/transport test` → FAIL
  (unknown option `peerFactory`).

- [ ] **Step 3: Implement in `relay-client.ts`:**

Imports — extend the `@cadre/protocol` import with `SignalMessage` (value) and
`type IceServer, type IceServersResponse`; add:

```typescript
import { WebRTCDataPath } from "./webrtc/data-path.js";
import type { PeerFactory } from "./webrtc/types.js";
```

Extend `RelayTransportClientOptions`:

```typescript
  /** 4b: WebRTC data-path peer backend. Omitted -> socket.io floor only (today's behavior). */
  peerFactory?: PeerFactory;
  /** 4c: privacy mode — only TURN candidates (no IP disclosure to the remote peer). */
  relayOnly?: boolean;
```

Add a field `private dataPath?: WebRTCDataPath;` and, at the end of `connect()` (after the
reconnect handler registration):

```typescript
    if (this.options.peerFactory) await this.startDataPath(socket);
```

Add the methods:

```typescript
  /** 4b: best-effort — any failure (no /ice-servers, peer ctor throws) leaves the socket floor. */
  private async startDataPath(socket: Socket): Promise<void> {
    const peerFactory = this.options.peerFactory;
    if (!peerFactory) return;
    let iceServers: IceServer[] = [];
    try {
      const fetchImpl = this.options.fetchImpl ?? fetch;
      const res = await fetchImpl(`${this.options.relayUrl}/ice-servers`, {
        headers: { authorization: `Bearer ${this.token}` },
      });
      if (res.ok) iceServers = ((await res.json()) as IceServersResponse).iceServers;
    } catch { /* no ICE servers: host candidates only (LAN/loopback still works) */ }
    const path = new WebRTCDataPath({
      role: "offerer",
      machineId: this.options.machineId,
      peerId: globalThis.crypto.randomUUID(),
      iceServers,
      relayOnly: this.options.relayOnly,
      peerFactory,
      signaling: {
        sendSignal: (msg) => socket.emit("signal", msg),
        onSignal: (cb) => {
          const handler = (raw: unknown) => {
            const parsed = SignalMessage.safeParse(raw);
            if (parsed.success) cb(parsed.data);
          };
          socket.on("signal", handler);
          return () => { socket.off("signal", handler); };
        },
      },
    });
    path.onFrame((data) => {
      try { this.onFrame(JSON.parse(data)); } catch { /* malformed channel payload: drop */ }
    });
    try {
      await path.start();
      this.dataPath = path;
    } catch {
      path.close(); // peer backend unavailable: stay on the floor
    }
  }
```

Rework `emitFrame` to build the frame once and pick the carrier:

```typescript
  private emitFrame(command: ClientCommandMsg): void {
    const socket = this.socket;
    if (!socket) return;
    const key = this.keyFor(command);
    if (!key) {
      void this.refetchOnce(); // key may have been granted since connect
      return;
    }
    const sealed = secretboxSeal(JSON.stringify(command), key);
    const scope = MACHINE_SCOPE_COMMANDS.has(command.type) ? "machine" : "session";
    const frame = {
      type: "relay.frame", scope, machineId: this.options.machineId,
      ...(scope === "session" ? { sessionId: (command as { sessionId: string }).sessionId } : {}),
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    };
    if (this.dataPath?.isOpen) {
      try {
        this.dataPath.send(JSON.stringify(frame));
        return;
      } catch { /* oversized/raced send: fall through to the floor */ }
    }
    socket.emit("frame", frame);
  }
```

And in `close()`, before disconnecting the socket:

```typescript
    this.dataPath?.close();
    this.dataPath = undefined;
```

- [ ] **Step 4: Verify pass** — `pnpm --filter @cadre/transport test && pnpm --filter @cadre/transport typecheck` → ALL PASS (old tests untouched: no `peerFactory` = no behavior change).

- [ ] **Step 5: Commit** — `feat(transport): relay client rides an open WebRTC data channel`

---

## Task 5: `RelayForwarder` — answerer integration

**Files:**
- Modify: `packages/daemon/src/forwarder.ts`
- Modify: `packages/daemon/src/forwarder.test.ts`

Behavior pinned (spec §1/§4):
- Only relay-stamped signals (`senderUserId` present) are honored; a `kind:"offer"` creates a
  fresh answerer path for that user, **replacing** any existing one.
- ICE servers are fetched from `GET /ice-servers` per offer (ephemeral TURN creds expire); a
  401 re-authenticates once; failure → `[]`.
- Frames arriving on a channel are attributed to the **channel-bound user** — any
  `senderUserId` inside the frame is ignored.
- Targeted replies (`sendEvent(event, target)`) prefer that user's open channel; broadcasts
  (no target) stay on the socket scope rooms.

- [ ] **Step 1: Write failing tests** — `packages/daemon/src/forwarder.test.ts`.

Harness changes:
1. In `makeFakeSocket()`'s emit override, record signals too (insert before the final return):

```typescript
    if (event === "signal") { socket.sent.push({ event, payload }); return realEmit(event, payload); }
```

2. In `makeHarness()`'s `fetchImpl`, add a branch:

```typescript
    if (url.endsWith("/ice-servers")) {
      return { ok: true, json: async () => ({ iceServers: [{ urls: ["stun:s:3478"] }], ttlSeconds: 3600 }) };
    }
```

3. Give `makeHarness` an optional peer factory: change the signature to
   `function makeHarness(extra: { peerFactory?: PeerFactory } = {})` and pass
   `peerFactory: extra.peerFactory` into the `RelayForwarder` options. Import
   `type { PeerFactory } from "@cadre/transport"`.

4. Add a controllable fake peer (top level of the file):

```typescript
function makeFakePeer() {
  const cbs: { desc?: (sdp: string, type: "offer" | "answer") => void; open?: () => void; close?: () => void; msg?: (data: string) => void } = {};
  const peer = {
    sent: [] as string[],
    closed: false,
    opts: undefined as { role?: string; iceServers?: unknown } | undefined,
    accepted: [] as { sdp: string; type: string }[],
    start: async () => undefined,
    acceptRemoteDescription: async (sdp: string, type: string) => { peer.accepted.push({ sdp, type }); },
    addRemoteCandidate: () => undefined,
    onLocalDescription: (cb: (sdp: string, type: "offer" | "answer") => void) => { cbs.desc = cb; },
    onLocalCandidate: () => undefined,
    onChannelOpen: (cb: () => void) => { cbs.open = cb; },
    onChannelClose: (cb: () => void) => { cbs.close = cb; },
    onMessage: (cb: (data: string) => void) => { cbs.msg = cb; },
    onStateChange: () => undefined,
    selectedCandidatePair: () => undefined,
    send: (data: string) => { peer.sent.push(data); },
    close: () => { peer.closed = true; },
    fireAnswer: () => cbs.desc?.("v=0-answer", "answer"),
    fireOpen: () => cbs.open?.(),
    fireClose: () => cbs.close?.(),
    fireMessage: (data: string) => cbs.msg?.(data),
  };
  return peer;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
```

New tests (inside `describe("RelayForwarder", …)`):

```typescript
  it("answers a relay-stamped offer with a targeted answer signal", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({ peerFactory: (opts) => { const p = makeFakePeer(); p.opts = opts as never; peers.push(p); return p as never; } });
    await h.forwarder.start();
    h.socket.emit("signal", {
      type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner",
      body: { kind: "offer", sdp: "v=0-offer" },
    });
    await settle();
    await settle(); // ice fetch + path start are async
    expect(peers).toHaveLength(1);
    expect(peers[0]!.opts!.role).toBe("answerer");
    expect(peers[0]!.opts!.iceServers).toEqual([{ urls: ["stun:s:3478"] }]);
    expect(peers[0]!.accepted).toEqual([{ sdp: "v=0-offer", type: "offer" }]);
    peers[0]!.fireAnswer();
    // the inbound offer is also recorded in sent (the fake socket records all "signal" emits) — pick the answer
    const answer = h.socket.sent
      .filter((m) => m.event === "signal")
      .map((m) => m.payload as { targetUserId?: string; peerId: string; body: { kind: string } })
      .find((p) => p.body.kind === "answer")!;
    expect(answer.targetUserId).toBe("u-owner");
    expect(answer.peerId).toBe("p-1");
    expect(answer.body.kind).toBe("answer");
  });

  it("ignores unstamped offers (no relay-verified sender)", async () => {
    const peers: unknown[] = [];
    const h = makeHarness({ peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; } });
    await h.forwarder.start();
    h.socket.emit("signal", { type: "relay.signal", machineId: "m-relay", peerId: "p-1", body: { kind: "offer", sdp: "v=0" } });
    await settle();
    expect(peers).toHaveLength(0);
  });

  it("a new offer for the same user replaces the old path", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({ peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; } });
    await h.forwarder.start();
    const offer = (peerId: string) => ({ type: "relay.signal", machineId: "m-relay", peerId, senderUserId: "u-owner", body: { kind: "offer", sdp: "v=0" } });
    h.socket.emit("signal", offer("p-1"));
    await settle(); await settle();
    h.socket.emit("signal", offer("p-2"));
    await settle(); await settle();
    expect(peers).toHaveLength(2);
    expect(peers[0]!.closed).toBe(true);
    expect(peers[1]!.closed).toBe(false);
  });

  it("attributes channel frames to the channel-bound user, ignoring any in-frame sender", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({ peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; } });
    await h.forwarder.start();
    h.socket.emit("signal", { type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner", body: { kind: "offer", sdp: "v=0" } });
    await settle(); await settle();
    peers[0]!.fireOpen();

    const machineGrant = h.grants().find((g) => g.scope === "machine")!;
    const machineKey = h.openGrant(machineGrant)!;
    const sealed = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    peers[0]!.fireMessage(JSON.stringify({
      type: "relay.frame", scope: "machine", machineId: "m-relay",
      senderUserId: "u-evil", // must be ignored — the channel binding wins
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    }));
    await settle();
    expect(h.handled).toHaveLength(1);
    expect(h.handled[0]!.command.type).toBe("session.list");
    expect(h.handled[0]!.ctx.connectionId).toBe("relay:m-relay:u-owner");
    expect(h.handled[0]!.ctx.identity?.userId).toBe("u-owner");
  });

  it("targeted replies ride the open channel and fall back to the socket when closed", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({ peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; } });
    await h.forwarder.start();
    h.socket.emit("signal", { type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner", body: { kind: "offer", sdp: "v=0" } });
    await settle(); await settle();
    peers[0]!.fireOpen();

    const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
    const sealed = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    const frame = (nonce: string, ciphertext: string) => JSON.stringify({
      type: "relay.frame", scope: "machine", machineId: "m-relay", nonce, ciphertext,
    });
    peers[0]!.fireMessage(frame(sealed.nonce, sealed.ciphertext));
    await settle();
    const socketFramesBefore = h.frames().length;
    h.handled[0]!.ctx.reply({ type: "session.list.result", sessions: [] });
    expect(peers[0]!.sent).toHaveLength(1); // reply rode the channel
    expect(h.frames()).toHaveLength(socketFramesBefore); // not the socket
    const reply = JSON.parse(peers[0]!.sent[0]!) as { nonce: string; ciphertext: string };
    expect(JSON.parse(secretboxOpen({ nonce: reply.nonce, ciphertext: reply.ciphertext }, machineKey)!))
      .toEqual({ type: "session.list.result", sessions: [] });

    peers[0]!.fireClose();
    h.handled[0]!.ctx.reply({ type: "session.list.result", sessions: [] });
    expect(peers[0]!.sent).toHaveLength(1); // channel closed: not used
    const socketReply = h.frames().at(-1)! as { targetUserId?: string };
    expect(socketReply.targetUserId).toBe("u-owner"); // floor reply, 3R-targeted
  });
```

- [ ] **Step 2: Verify failure** — `pnpm --filter cadred test` → FAIL (unknown option `peerFactory`).

- [ ] **Step 3: Implement in `forwarder.ts`:**

Imports — extend the `@cadre/protocol` value import with `SignalMessage` and the type import
with `IceServer, IceServersResponse`; extend the `@cadre/transport` type import with
`PeerFactory`; add a value import:

```typescript
import { WebRTCDataPath } from "@cadre/transport";
```

Extend `RelayForwarderOptions`:

```typescript
  /** 4b: WebRTC answerer backend (the daemon composition root passes createNodePeer).
   *  Omitted -> socket.io frames only. */
  peerFactory?: PeerFactory;
```

Add fields:

```typescript
  /** 4b: one answerer path per relay-verified user; a new offer replaces the old path. */
  private readonly dataPaths = new Map<string, WebRTCDataPath>();
  private readonly signalBuses = new Map<string, SignalBus>();
```

Add a small buffering bus above the class (the offer arrives before the async ICE fetch
completes; later candidates must not be lost):

```typescript
/** Buffers signals until the data path subscribes (the answerer is created asynchronously). */
interface SignalBus {
  push(msg: SignalMessage): void;
  subscribe(cb: (msg: SignalMessage) => void): () => void;
}

function makeSignalBus(): SignalBus {
  const queue: SignalMessage[] = [];
  let deliver: ((msg: SignalMessage) => void) | undefined;
  return {
    push(msg) {
      if (deliver) deliver(msg);
      else queue.push(msg);
    },
    subscribe(cb) {
      deliver = cb;
      for (const msg of queue.splice(0)) cb(msg);
      return () => { if (deliver === cb) deliver = undefined; };
    },
  };
}
```

In `start()`, next to `socket.on("frame", …)`:

```typescript
    socket.on("signal", (raw: unknown) => void this.onSignal(raw));
```

In `stop()`:

```typescript
    for (const path of this.dataPaths.values()) path.close();
    this.dataPaths.clear();
    this.signalBuses.clear();
```

Add the methods:

```typescript
  private async fetchIceServers(): Promise<IceServer[]> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const get = () => fetchImpl(`${this.options.relayUrl}/ice-servers`, {
      headers: { authorization: `Bearer ${this.restToken}` },
    });
    try {
      let res = await get();
      if (res.status === 401) { await this.authenticate(); res = await get(); }
      if (!res.ok) return [];
      return ((await res.json()) as IceServersResponse).iceServers;
    } catch {
      return []; // no ICE servers: host candidates only
    }
  }

  private async onSignal(raw: unknown): Promise<void> {
    const peerFactory = this.options.peerFactory;
    const socket = this.socket;
    if (!peerFactory || !socket) return;
    const parsed = SignalMessage.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    const msg = parsed.data;
    const sender = msg.senderUserId; // relay-stamped; an unstamped signal is untrusted
    if (!sender) return;

    if (msg.body.kind !== "offer") {
      this.signalBuses.get(sender)?.push(msg);
      return;
    }

    // Fresh peer per attempt: a new offer replaces the user's existing path (spec §1/4b §4).
    this.dataPaths.get(sender)?.close();
    this.dataPaths.delete(sender);
    const bus = makeSignalBus();
    this.signalBuses.set(sender, bus);
    bus.push(msg); // the offer itself is delivered once the path subscribes

    const iceServers = await this.fetchIceServers();
    if (this.signalBuses.get(sender) !== bus) return; // superseded while fetching
    const path = new WebRTCDataPath({
      role: "answerer",
      machineId: this.options.machineId,
      peerId: msg.peerId,
      iceServers,
      relayOnly: msg.relayOnly, // policy enforcement lands in 4c; pass-through is harmless
      peerFactory,
      userId: sender,
      signaling: {
        sendSignal: (out) => socket.emit("signal", out),
        onSignal: (cb) => bus.subscribe(cb),
      },
    });
    this.dataPaths.set(sender, path);
    path.onFrame((data) => this.onChannelFrame(sender, data));
    await path.start();
  }

  /** Channel frames are attributed to the channel-bound user (relay-verified at signaling
   *  time) — any senderUserId inside the frame is ignored. */
  private onChannelFrame(sender: string, data: string): void {
    let raw: unknown;
    try { raw = JSON.parse(data); } catch { return; }
    const parsed = RelayFrame.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    this.dispatchFrame(parsed.data, sender);
  }
```

Refactor `onFrame` so both carriers share one dispatch path — replace its body after the
parse/machineId guard with a call to `dispatchFrame`, moving everything below the guard into
the new method:

```typescript
  private onFrame(raw: unknown): void {
    const parsed = RelayFrame.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    // Trustworthy only because the relay stamps it over anything client-set (RelayFrame.senderUserId).
    this.dispatchFrame(parsed.data, parsed.data.senderUserId);
  }

  private dispatchFrame(frame: RelayFrame, sender: string | undefined): void {
    const key = frame.scope === "machine" ? this.machineKey : this.sessionKeys.get(frame.sessionId ?? "");
    if (!key) return;
    const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
    if (plain === null) return;
    let json: unknown;
    try { json = JSON.parse(plain); } catch { return; }
    const decoded = decodeClientCommand(json);
    if (!decoded.success) return; // zero-trust boundary: drop, never throw
    const command = decoded.data;
    if (command.type === "client.hello") {
      if (sender) this.identities.set(sender, { userId: sender, name: command.name }); // verified id wins
      else this.identity = { userId: command.userId, name: command.name }; // legacy relay: single slot
      return;
    }
    if (sender) {
      this.options.handle(command, {
        connectionId: `relay:${this.options.machineId}:${sender}`,
        identity: this.identities.get(sender) ?? { userId: sender, name: sender },
        reply: (event) => this.sendEvent(event, sender),
      });
      return;
    }
    this.options.handle(command, {
      connectionId: `relay:${this.options.machineId}`,
      identity: this.identity,
      reply: (event) => this.sendEvent(event),
    });
  }
```

Rework `sendEvent` to build the frame once and pick the carrier (targeted-only; broadcasts
keep the socket scope rooms so floor viewers and presence stay correct — overview §2):

```typescript
  /** 3R: replies carry targetUserId so the relay delivers to the requesting user only.
   *  4b: if that user has an open data channel, the reply rides it instead (no relay hop). */
  private sendEvent(event: DaemonEventMsg, targetUserId?: string): void {
    const socket = this.socket;
    if (!socket) return;
    let frame: RelayFrame;
    if (event.type === "session.list.result") {
      const sealed = secretboxSeal(JSON.stringify(event), this.machineKey);
      frame = {
        type: "relay.frame", scope: "machine", machineId: this.options.machineId,
        ...(targetUserId ? { targetUserId } : {}),
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      };
    } else {
      // session.event / session.lifecycle / presence / turn all carry sessionId
      const sessionId = (event as { sessionId: string }).sessionId;
      const sealed = secretboxSeal(JSON.stringify(event), this.ensureSessionKey(sessionId));
      frame = {
        type: "relay.frame", scope: "session", machineId: this.options.machineId, sessionId,
        ...(targetUserId ? { targetUserId } : {}),
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      };
    }
    if (targetUserId) {
      const path = this.dataPaths.get(targetUserId);
      if (path?.isOpen) {
        try {
          path.send(JSON.stringify(frame));
          return;
        } catch { /* oversized/raced send: fall through to the floor */ }
      }
    }
    socket.emit("frame", frame);
  }
```

- [ ] **Step 4: Verify pass** — `pnpm --filter cadred test && pnpm --filter cadred typecheck` →
  ALL PASS (existing forwarder tests unchanged — no `peerFactory`, no behavior change).

- [ ] **Step 5: Commit** — `feat(cadred): forwarder answers WebRTC offers — channel-bound identity, targeted replies over the channel`

---

## Task 6: Wiring (CLI + daemon) and the full-path e2e

**Files:**
- Modify: `packages/cli/src/cli.ts`, `packages/cli/src/daemon.ts`
- Create: `packages/cli/src/webrtc-e2e.test.ts`

- [ ] **Step 1: CLI wiring** — in `packages/cli/src/cli.ts`, add a module-level helper near the
  imports:

```typescript
import type { PeerFactory } from "@cadre/transport";

/** WebRTC is an optimization: if the native binding is unavailable, stay on the socket floor. */
async function loadNodePeerFactory(): Promise<PeerFactory | undefined> {
  try {
    return (await import("@cadre/transport/webrtc-node")).createNodePeer;
  } catch {
    return undefined;
  }
}
```

In the relay-mode branch (`if (parsed.machine) { … }`), make the construction:

```typescript
    client = new RelayTransportClient({
      relayUrl: user.relayUrl,
      machineId: parsed.machine,
      identity: { userId: user.userId, publicKey: user.publicKey, secretKey: user.secretKey },
      peerFactory: await loadNodePeerFactory(),
    });
```

- [ ] **Step 2: Daemon wiring** — in `packages/cli/src/daemon.ts`, inside the `if (config && manager)`
  block, thread the same factory into the forwarder options:

```typescript
    forwarder = new RelayForwarder({
      relayUrl: config.relayUrl,
      machineId: config.machineId,
      publicKey: config.publicKey,
      secretKey: config.secretKey,
      peerFactory: await loadNodePeerFactory(),
      listSessions: () => relayManager.listSessionSummaries(),
      onEvent: (cb) => relayManager.onEvent(cb),
      handle: (command, ctx) => relayManager.handle(command, ctx),
      listLocalPresence: () => relayManager.listLocalPresence(),
      emitExternalPresence: (msg) => relayManager.emitExternalPresence(msg),
      setDefaultRole: (userId, role) => relayManager.setDefaultRole(userId, role),
    });
```

with the same `loadNodePeerFactory` helper defined in `daemon.ts` (duplicate the 6-line
helper rather than exporting it from `cli.ts` — `daemon.ts` must not import the CLI entry).
Import `type { PeerFactory } from "@cadre/transport"`.

- [ ] **Step 3: Desktop wiring** — in `packages/client/src/store/controller.ts`, extend the
  transport import and construction:

```typescript
import { RelayTransportClient, createBrowserPeer } from "@cadre/transport/client";
```

```typescript
        await engine.connectWith(new RelayTransportClient({
          relayUrl: relayUser.relayUrl,
          machineId,
          identity: { userId: relayUser.userId, publicKey: relayUser.publicKey, secretKey: relayUser.secretKey },
          peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
        }));
```

(The `typeof` guard keeps jsdom/unit tests and exotic webviews on the socket floor.)

- [ ] **Step 4: Write the e2e test** — `packages/cli/src/webrtc-e2e.test.ts`. Mirror the
  `relay-e2e.test.ts` harness (same imports/bootstrap: in-memory store + `buildApp` +
  `attachLive` + `runPair`; copy the `host` fake and grant helpers verbatim), with these
  deltas:

  1. `buildApp` gets an `iceConfig: { stunUrl: "stun:127.0.0.1:3478" }` dep (exercises
     `GET /ice-servers` for real; loopback connects via host candidates regardless).
  2. Record relay-inbound traffic per event name: in the `io.use` middleware push
     `{ event, payload }` pairs (`socket.onAny((event, ...args) => …)`) into a `wire` array
     instead of payload-only strings.
  3. Both ends get the real node peer: `import { createNodePeer } from "@cadre/transport/webrtc-node";`
     — `RelayForwarder` gets `peerFactory: createNodePeer`, `RelayTransportClient` gets
     `peerFactory: createNodePeer`.
  4. Expose open-state: add a public getter to `RelayTransportClient` in
     `packages/transport/src/relay-client.ts` (part of this task, trivial):

```typescript
  /** 4b: true while frames ride the WebRTC data channel (4c surfaces this as telemetry). */
  get dataPathOpen(): boolean {
    return this.dataPath?.isOpen ?? false;
  }
```

  The test body:

```typescript
  it("opens a data channel and carries post-open machine round-trips off the relay", async () => {
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true), { timeout: 20_000 });
    expect(wire.some((m) => m.event === "signal")).toBe(true); // signaling went through the relay

    const framesBefore = wire.filter((m) => m.event === "frame").length;
    const events: DaemonEventMsg[] = [];
    const unsubscribe = client.onEvent((event) => events.push(event));
    try {
      client.send({ type: "session.list" });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.list.result")).toBe(true), { timeout: 10_000 });
    } finally {
      unsubscribe();
    }
    // Round-trip completed, yet the relay saw no new frame from either side: both legs rode the channel.
    expect(wire.filter((m) => m.event === "frame").length).toBe(framesBefore);
  }, 40_000);
```

  Also add a teardown note: `afterAll` closes client/forwarder/io/app exactly like
  `relay-e2e.test.ts` (the transport's `close()` closes the data path; node-datachannel's
  worker threads exit with the process — if vitest hangs, add
  `import nodeDataChannel from "node-datachannel"; nodeDataChannel.cleanup();` at the end of
  `afterAll`).

- [ ] **Step 5: Verify** — `pnpm --filter cadre-cli test` (or the repo's per-package test
  command for `packages/cli`) → new e2e PASS, existing `relay-e2e`/`share-e2e` PASS
  (they run with no peerFactory → pure floor, proving the fallback). Then
  `pnpm -r typecheck && pnpm -r build`.

- [ ] **Step 6: Commit** — split in two:
  1. `feat(cli): wire node WebRTC peer into relay client + daemon forwarder` (cli.ts,
     daemon.ts, relay-client getter, webrtc-e2e.test.ts)
  2. `feat(desktop): browser WebRTC peer for relay-mode sessions` (controller.ts)

---

## Notes for the implementer

- **Order:** 1 → 2 → 3 → 4 → 5 → 6. Task 4 needs 1; Task 5 needs 1; Task 6 needs 2+4+5.
- **The channel binding is the security boundary** (spec §1): the daemon must never read
  `senderUserId` out of a channel frame. The only trusted identity inputs are the relay
  stamp on signals (answerer creation) and the relay stamp on socket frames.
- **Broadcasts stay on the socket** (overview §2): `sendEvent` without `targetUserId` —
  presence, lifecycle, live session events — keeps using the scope rooms. Only
  client→daemon commands and targeted replies ride the channel in 4b.
- **Fresh peer per attempt:** never re-offer onto an existing `RtcDataPeer`;
  `WebRTCDataPath` enforces single-use, the forwarder replaces paths per offer, 4c adds
  client-side re-establish.
- **Failure = floor, never error:** missing `/ice-servers`, factory throw, oversized
  channel send — every failure path degrades to `socket.emit("frame", …)`.
- **Verify against code at implement time:** harness field names in
  `relay-client.test.ts` / `forwarder.test.ts` / `relay-e2e.test.ts` are quoted from
  2026-06-12 main; if reality drifted, adapt minimally and note it in the commit body.
- **node-datachannel typings:** if 0.27's `.d.ts` disagrees with the casts shown
  (`iceServers as never`, callback arg types, `dc.isOpen()`), adapt the casts — do not
  change the `RtcDataPeer` surface.
