import { afterAll, describe, expect, it, vi } from "vitest";
import nodeDataChannel from "node-datachannel";
import { generateSymmetricKey, secretboxOpen, secretboxSeal } from "@cadre/crypto";
import type { SignalMessage } from "@cadre/protocol";
import { fromBinaryEnvelope, toBinaryEnvelope, type BinaryFrame } from "../binary-frame.js";
import {
  BinaryChunkReassembler, MAX_DATACHANNEL_MESSAGE_BYTES, chunkBinaryFrame, exceedsMessageLimit,
} from "./chunking.js";
import { WebRTCDataPath } from "./data-path.js";
import { createNodePeer } from "./node-peer.js";
import type { SignalingChannel } from "./types.js";

function signalingPair(): [SignalingChannel, SignalingChannel] {
  const handlersA = new Set<(msg: SignalMessage) => void>();
  const handlersB = new Set<(msg: SignalMessage) => void>();
  return [
    {
      sendSignal: (msg) => queueMicrotask(() => {
        // The relay stamps client-to-machine signals with the authenticated offerer.
        const stamped = { ...msg, senderUserId: "u-1" };
        for (const cb of handlersB) cb(stamped);
      }),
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

/** An open loopback pair, and the teardown for it. */
async function openPair(id: string): Promise<{ offerer: WebRTCDataPath; answerer: WebRTCDataPath; close: () => void }> {
  const [clientSignaling, daemonSignaling] = signalingPair();
  const offerer = new WebRTCDataPath({
    role: "offerer", machineId: id, peerId: `p-${id}`, iceServers: [],
    peerFactory: createNodePeer, signaling: clientSignaling,
  });
  const answerer = new WebRTCDataPath({
    role: "answerer", machineId: id, peerId: `p-${id}`, iceServers: [], userId: "u-1",
    peerFactory: createNodePeer, signaling: daemonSignaling,
  });
  await answerer.start();
  await offerer.start();
  await vi.waitFor(() => expect(offerer.isOpen && answerer.isOpen).toBe(true), { timeout: 15_000 });
  return { offerer, answerer, close: () => { offerer.close(); answerer.close(); } };
}

/** The wire shape both production senders build: a sealed `relay.frame` carrying one envelope. */
function seal(key: string, machineId: string, envelope: unknown): string {
  const sealed = secretboxSeal(JSON.stringify(envelope), key);
  return JSON.stringify({
    type: "relay.frame", scope: "machine", machineId,
    nonce: sealed.nonce, ciphertext: sealed.ciphertext,
  });
}

function open(key: string, data: string): BinaryFrame | null {
  const frame = JSON.parse(data) as { nonce: string; ciphertext: string };
  const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
  if (plain === null) return null;
  return fromBinaryEnvelope(JSON.parse(plain));
}

const HEADER = { type: "fs.readFile.chunk", requestId: "r-big", seq: 0, final: true } as const;

/**
 * §7.11. Deliberately in *this* file rather than its own: `nodeDataChannel.cleanup()` tears down a
 * process-wide native backend, and the binding's JS classes are process-global statics bound to
 * the first isolate that loads it. A second test file loading it is what segfaulted CI (#766:
 * "dc.onOpen is not a function", a napi handle-scope abort, or exit 139). `pool: "forks"` in
 * vitest.config.ts contains that, and `native-binding-guard.test.ts` keeps this the only loader.
 * One file, one backend, one cleanup.
 */
describe("WebRTC loopback, oversized payloads (real node-datachannel)", () => {
  it("measures the SCTP ceiling this chunker is sized against", async () => {
    const pair = await openPair("m-limit");
    try {
      const peer = (pair.offerer as unknown as { peer: { send(data: string): void } }).peer;
      expect(() => peer.send("x".repeat(MAX_DATACHANNEL_MESSAGE_BYTES))).not.toThrow();
      expect(() => peer.send("x".repeat(MAX_DATACHANNEL_MESSAGE_BYTES + 1)))
        .toThrow(/Message size exceeds limit/);
      // Two bytes per character, so half the characters and the same bytes: the limit counts
      // UTF-8 bytes, which is why the chunker measures bytes and not `String.length`.
      expect(() => peer.send("ä".repeat(MAX_DATACHANNEL_MESSAGE_BYTES / 2 + 1)))
        .toThrow(/Message size exceeds limit/);
    } finally {
      pair.close();
    }
  }, 45_000);

  it("cannot send a 1 MiB payload as one message, and can as chunks", async () => {
    const key = generateSymmetricKey();
    const pair = await openPair("m-chunk");
    // 1 MiB: `FsManager`'s default read frame, four times the whole SCTP message ceiling.
    const payload = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 7 + (i >> 8)) % 256);

    const received: BinaryFrame[] = [];
    const reassembler = new BinaryChunkReassembler();
    pair.answerer.onFrame((data) => {
      const frame = open(key, data);
      if (!frame) return;
      const done = reassembler.accept(frame);
      if (done) received.push(done);
    });

    try {
      // The gap this closes: one message is refused by SCTP outright.
      const whole = seal(key, "m-chunk", toBinaryEnvelope(HEADER, payload));
      expect(exceedsMessageLimit(whole)).toBe(true);
      const peer = (pair.offerer as unknown as { peer: { send(data: string): void } }).peer;
      expect(() => peer.send(whole)).toThrow(/Message size exceeds limit/);

      const chunks = chunkBinaryFrame(HEADER, payload);
      expect(chunks).not.toBeNull();
      expect(chunks!.length).toBeGreaterThan(4);
      for (const chunk of chunks!) {
        const wire = seal(key, "m-chunk", chunk);
        expect(exceedsMessageLimit(wire)).toBe(false);
        pair.offerer.send(wire);
      }

      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 20_000 });
      expect(received[0]!.header).toEqual(HEADER);
      expect(received[0]!.payload.byteLength).toBe(payload.byteLength);
      expect(Buffer.from(received[0]!.payload).equals(Buffer.from(payload))).toBe(true);
      expect(reassembler.pendingBytes).toBe(0);
    } finally {
      pair.close();
    }
  }, 60_000);

  it("keeps two interleaved oversized transfers apart on one channel", async () => {
    const key = generateSymmetricKey();
    const pair = await openPair("m-inter");
    const a = Uint8Array.from({ length: 600 * 1024 }, (_, i) => i % 256);
    const b = Uint8Array.from({ length: 600 * 1024 }, (_, i) => (i * 3) % 256);

    const received = new Map<string, BinaryFrame>();
    const reassembler = new BinaryChunkReassembler();
    pair.answerer.onFrame((data) => {
      const frame = open(key, data);
      if (!frame) return;
      const done = reassembler.accept(frame);
      if (done) received.set(done.header.requestId, done);
    });

    try {
      const chunksA = chunkBinaryFrame({ ...HEADER, requestId: "r-a" }, a)!;
      const chunksB = chunkBinaryFrame({ ...HEADER, requestId: "r-b" }, b)!;
      for (let i = 0; i < Math.max(chunksA.length, chunksB.length); i += 1) {
        // Alternating, and B's chunk goes first on odd rounds: neither transfer is contiguous.
        const round = i % 2 === 0 ? [chunksA[i], chunksB[i]] : [chunksB[i], chunksA[i]];
        for (const chunk of round) if (chunk) pair.offerer.send(seal(key, "m-inter", chunk));
      }
      await vi.waitFor(() => expect(received.size).toBe(2), { timeout: 20_000 });
      expect(Buffer.from(received.get("r-a")!.payload).equals(Buffer.from(a))).toBe(true);
      expect(Buffer.from(received.get("r-b")!.payload).equals(Buffer.from(b))).toBe(true);
      expect(reassembler.pendingGroups).toBe(0);
    } finally {
      pair.close();
    }
  }, 60_000);

  it("leaves nothing behind when the peer disappears mid-message", async () => {
    const key = generateSymmetricKey();
    const pair = await openPair("m-gone");
    const payload = Uint8Array.from({ length: 900 * 1024 }, (_, i) => i % 256);
    const seen: BinaryFrame[] = [];
    const reassembler = new BinaryChunkReassembler();
    pair.answerer.onFrame((data) => {
      const frame = open(key, data);
      if (!frame) return;
      const done = reassembler.accept(frame);
      if (done) seen.push(done);
    });

    try {
      const chunks = chunkBinaryFrame(HEADER, payload)!;
      for (const chunk of chunks.slice(0, -1)) pair.offerer.send(seal(key, "m-gone", chunk));
      await vi.waitFor(() => expect(reassembler.pendingGroups).toBe(1), { timeout: 20_000 });

      pair.offerer.close(); // the sender vanishes with the last chunk still owed
      await vi.waitFor(() => expect(pair.answerer.isOpen).toBe(false), { timeout: 20_000 });
      reassembler.reset(); // what the owning transport does when its channel goes

      expect(seen).toHaveLength(0);
      expect(reassembler.pendingGroups).toBe(0);
      expect(reassembler.pendingBytes).toBe(0);
    } finally {
      pair.close();
    }
  }, 60_000);
});
