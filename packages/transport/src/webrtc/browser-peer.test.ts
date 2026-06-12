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
