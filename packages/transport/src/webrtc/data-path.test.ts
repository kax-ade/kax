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
  fireState(state: string): void;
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
    fireState: (state) => (cbs.state as ((s: string) => void) | undefined)?.(state),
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

  it("classifies the active path from the selected candidate pair", async () => {
    const peers: FakePeer[] = [];
    let pair: { local: string; remote: string } | undefined;
    const signaling = makeSignaling();
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: (opts) => {
        const p = makeFakePeer(opts);
        p.selectedCandidatePair = () => pair;
        peers.push(p);
        return p;
      },
      signaling,
    });
    await path.start();
    expect(path.activePath()).toBe("relay-socket"); // not open yet
    peers[0]!.fireOpen();
    expect(path.activePath()).toBe("direct"); // open, no pair info -> assume direct
    pair = { local: "candidate:1 1 UDP 999 10.0.0.2 50000 typ host", remote: "candidate:2 1 UDP 999 93.184.216.34 3478 typ relay raddr ..." };
    expect(path.activePath()).toBe("relay-turn");
    pair = { local: "candidate:1 1 UDP 999 10.0.0.2 50000 typ host", remote: "candidate:2 1 UDP 999 10.0.0.3 50001 typ host" };
    expect(path.activePath()).toBe("direct");
    pair = { local: "candidate:1 1 UDP 999 1.2.3.4 60000 typ srflx raddr 10.0.0.2", remote: "candidate:2 1 UDP 999 5.6.7.8 60001 typ srflx" };
    expect(path.activePath()).toBe("direct"); // srflx is still peer-to-peer
    peers[0]!.fireClose();
    expect(path.activePath()).toBe("relay-socket");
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
    const state = vi.fn();
    const frame = vi.fn();
    path.onStateChange(state);
    path.onFrame(frame);
    await path.start();
    const peer = peers[0]!;
    peer.fireOpen();
    path.close();
    expect(peer.closed).toBe(true);
    expect(path.isOpen).toBe(false);
    peer.fireState("failed");
    peer.fireOpen();
    expect(path.isOpen).toBe(false);
    peer.fireClose();
    peer.fireMessage("late frame");
    peer.fireLocalDescription("late offer", "offer");
    peer.fireLocalCandidate("late candidate");
    signaling.push({ type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "answer", sdp: "x" } });
    await settle();
    expect(peer.acceptedDescriptions).toHaveLength(0);
    expect(state.mock.calls).toEqual([["open"]]);
    expect(frame).not.toHaveBeenCalled();
    expect(signaling.sent).toEqual([]);
  });

  it("cleans up an offerer whose peer rejects startup", async () => {
    const signaling = makeSignaling();
    const peer = makeFakePeer({ role: "offerer", iceServers: [] });
    vi.mocked(peer.start).mockRejectedValueOnce(new Error("startup failed"));
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: () => peer, signaling,
    });
    await expect(path.start()).rejects.toThrow("startup failed");
    expect(peer.closed).toBe(true);
    signaling.push({ type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "answer", sdp: "answer" } });
    await settle();
    expect(peer.acceptedDescriptions).toEqual([]);
  });

  it("preserves the startup error when the partially initialized peer cannot close", async () => {
    const peer = makeFakePeer({ role: "offerer", iceServers: [] });
    vi.mocked(peer.start).mockRejectedValueOnce(new Error("startup failed"));
    peer.close = () => { throw new Error("close failed"); };
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: () => peer, signaling: makeSignaling(),
    });
    await expect(path.start()).rejects.toThrow("startup failed");
  });

  it.each([false, true])("close during startup keeps the peer detached (rejects: %s)", async (rejects) => {
    const signaling = makeSignaling();
    const peer = makeFakePeer({ role: "offerer", iceServers: [] });
    let finish!: () => void;
    vi.mocked(peer.start).mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finish = () => rejects ? reject(new Error("startup failed")) : resolve();
    }));
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: () => peer, signaling,
    });
    const start = path.start();
    path.close();
    finish();
    if (rejects) await expect(start).rejects.toThrow("startup failed");
    else await start;
    peer.fireLocalDescription("late offer", "offer");
    peer.fireOpen();
    expect(peer.closed).toBe(true);
    expect(path.isOpen).toBe(false);
    expect(signaling.sent).toEqual([]);
  });
});
