import { describe, expect, it } from "vitest";
import { SignalMessage, SignalBody, IceServer, IceServersResponse } from "./signaling.js";

describe("signaling schemas (4a)", () => {
  it("round-trips offer/answer/ice bodies", () => {
    expect(SignalBody.parse({ kind: "offer", sdp: "v=0" })).toEqual({ kind: "offer", sdp: "v=0" });
    expect(SignalBody.parse({ kind: "answer", sdp: "v=0" })).toEqual({ kind: "answer", sdp: "v=0" });
    const ice = { kind: "ice", candidate: "candidate:1 1 UDP ...", sdpMid: "0", sdpMLineIndex: 0 };
    expect(SignalBody.parse(ice)).toEqual(ice);
    expect(SignalBody.parse({ kind: "ice", candidate: "" })).toEqual({ kind: "ice", candidate: "" }); // end-of-candidates
    expect(SignalBody.safeParse({ kind: "offer", sdp: "" }).success).toBe(false);
    expect(SignalBody.safeParse({ kind: "bogus" }).success).toBe(false);
  });

  it("round-trips a routed SignalMessage with stamped/target ids", () => {
    const base = { type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "offer", sdp: "v=0" } };
    expect(SignalMessage.parse(base)).toEqual(base);
    const stamped = { ...base, senderUserId: "u-1", relayOnly: true };
    expect(SignalMessage.parse(stamped)).toEqual(stamped);
    const targeted = { ...base, body: { kind: "answer", sdp: "v=0" }, targetUserId: "u-2" };
    expect(SignalMessage.parse(targeted)).toEqual(targeted);
    expect(SignalMessage.safeParse({ ...base, peerId: "" }).success).toBe(false);
  });

  it("round-trips ICE server config", () => {
    expect(IceServer.parse({ urls: ["stun:h:3478"] })).toEqual({ urls: ["stun:h:3478"] });
    const turn = { urls: ["turn:h:3478", "turns:h:5349"], username: "123:u-1", credential: "abc" };
    expect(IceServer.parse(turn)).toEqual(turn);
    const resp = { iceServers: [turn], ttlSeconds: 3600 };
    expect(IceServersResponse.parse(resp)).toEqual(resp);
    expect(IceServersResponse.safeParse({ iceServers: [], ttlSeconds: 0 }).success).toBe(false);
  });
});
