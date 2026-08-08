import { afterAll, describe, expect, it, vi } from "vitest";
import nodeDataChannel from "node-datachannel";
import { generateSymmetricKey, secretboxOpen, secretboxSeal } from "@cadre/crypto";
import type { SignalMessage } from "@cadre/protocol";
import { fromBinaryEnvelope, toBinaryEnvelope } from "../binary-frame.js";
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

  it("carries a binary frame end to end over a real data channel", async () => {
    const key = generateSymmetricKey();
    const [clientSignaling, daemonSignaling] = signalingPair();

    const offerer = new WebRTCDataPath({
      role: "offerer", machineId: "m-bin", peerId: "p-bin", iceServers: [],
      peerFactory: createNodePeer, signaling: clientSignaling,
    });
    const answerer = new WebRTCDataPath({
      role: "answerer", machineId: "m-bin", peerId: "p-bin", iceServers: [], userId: "u-1",
      peerFactory: createNodePeer, signaling: daemonSignaling,
    });

    // 64 KiB of non-ASCII bytes, covering every byte value: the case a text-only channel would
    // corrupt if the envelope were not base64.
    //
    // Not larger, and this is a real constraint rather than test convenience: SCTP caps a single
    // data-channel message (libdatachannel refuses over ~256 KiB with "Message size exceeds
    // limit"), and the base64 envelope inflates the payload by 4/3 before the seal adds its own.
    // A bulk payload over ~150 KiB **must** be chunked to cross the P2P path — which is what the
    // header's `seq`/`final` fields exist for.
    const payload = Uint8Array.from({ length: 64 * 1024 }, (_, i) => i % 256);
    const echoes: { header: { requestId: string }; payload: Uint8Array }[] = [];

    offerer.onFrame((data) => {
      const frame = JSON.parse(data) as { nonce: string; ciphertext: string };
      const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
      const decoded = fromBinaryEnvelope(JSON.parse(plain!));
      if (decoded) echoes.push(decoded as { header: { requestId: string }; payload: Uint8Array });
    });
    answerer.onFrame((data) => {
      const frame = JSON.parse(data) as { nonce: string; ciphertext: string };
      const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
      const decoded = fromBinaryEnvelope(JSON.parse(plain!))!;
      const sealed = secretboxSeal(
        JSON.stringify(toBinaryEnvelope({ ...decoded.header, type: "fs.readFile.chunk.echo" }, decoded.payload)),
        key,
      );
      answerer.send(JSON.stringify({
        type: "relay.frame", scope: "machine", machineId: "m-bin",
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      }));
    });

    try {
      await answerer.start();
      await offerer.start();
      await vi.waitFor(() => expect(offerer.isOpen && answerer.isOpen).toBe(true), { timeout: 15_000 });

      const sealed = secretboxSeal(
        JSON.stringify(toBinaryEnvelope({ type: "fs.readFile.chunk", requestId: "r-1", final: true }, payload)),
        key,
      );
      offerer.send(JSON.stringify({
        type: "relay.frame", scope: "machine", machineId: "m-bin",
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      }));

      await vi.waitFor(() => expect(echoes).toHaveLength(1), { timeout: 15_000 });
      expect(echoes[0]!.header.requestId).toBe("r-1");
      expect(echoes[0]!.payload.byteLength).toBe(payload.byteLength);
      for (let i = 0; i < payload.length; i += 1021) expect(echoes[0]!.payload[i]).toBe(payload[i]);
    } finally {
      offerer.close();
      answerer.close();
    }
  }, 45_000);
});
