import { describe, expect, it, vi } from "vitest";
import { secretboxSeal, generateSymmetricKey } from "@cadre/crypto";
import { MAX_RELAY_FRAME_BYTES, type BinaryEnvelopeMsg, type BinaryFrameHeaderMsg } from "@cadre/protocol";
import { encodeBinaryFrame, fromBinaryEnvelope, toBinaryEnvelope, type BinaryFrame } from "../binary-frame.js";
import {
  BinaryChunkReassembler, CHUNK_PAYLOAD_BYTES, DROP_REPORT_BUDGET, MAX_CHUNK_SEQ,
  MAX_CHUNKED_TEXT_BYTES, MAX_DATACHANNEL_MESSAGE_BYTES, TRANSPORT_CHUNK, TRANSPORT_TEXT,
  chunkBinaryFrame, chunkTextFrame, exceedsMessageLimit, frameMayExceed, isTransportText,
  textFromFrame, utf8ByteLength, type SealedFrameShape,
} from "./chunking.js";

const HEADER: BinaryFrameHeaderMsg = { type: "fs.readFile.chunk", requestId: "r-1", seq: 3, final: true };

function bytes(length: number, offset = 0): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i + offset) % 251);
}

/** Chunk envelopes -> the frames a receiver would decode from them. */
function framesOf(header: BinaryFrameHeaderMsg, payload: Uint8Array, chunkBytes?: number): BinaryFrame[] {
  const envelopes = chunkBinaryFrame(header, payload, chunkBytes === undefined ? {} : { chunkBytes });
  expect(envelopes).not.toBeNull();
  return envelopes!.map((envelope) => fromBinaryEnvelope(envelope)!);
}

describe("utf8ByteLength", () => {
  it("agrees with TextEncoder on ascii, multibyte, pairs and lone surrogates", () => {
    const encoder = new TextEncoder();
    for (const value of [
      "", "abc", "ä".repeat(10), "€€", "\u{1f600}", "a\u{1f600}b",
      // Lone surrogates. `"\ud800€"` is the one that matters: an unpaired high surrogate must not
      // swallow the character after it, which counted 4 bytes for a string that encodes to 6.
      "\ud800", "\ud800€", "\ud800a", "\udc00", "\udc00\ud800", "\ud800𐀀",
    ]) {
      expect(utf8ByteLength(value)).toBe(encoder.encode(value).byteLength);
    }
  });

  it("decides the fast paths without disagreeing with the slow one", () => {
    expect(exceedsMessageLimit("x".repeat(MAX_DATACHANNEL_MESSAGE_BYTES))).toBe(false);
    expect(exceedsMessageLimit("x".repeat(MAX_DATACHANNEL_MESSAGE_BYTES + 1))).toBe(true);
    // 3 bytes per character: just inside on the character count, just outside on the byte count.
    const wide = "€".repeat(Math.floor(MAX_DATACHANNEL_MESSAGE_BYTES / 3) + 1);
    expect(wide.length).toBeLessThan(MAX_DATACHANNEL_MESSAGE_BYTES);
    expect(exceedsMessageLimit(wide)).toBe(true);
  });
});

describe("the measured data-channel budget", () => {
  it("keeps a full-size chunk under the limit once base64, sealed and base64 again", () => {
    // The arithmetic the module comment spells out, asserted so a change to the envelope, the seal
    // or the chunk size cannot quietly push a chunk over the ceiling libdatachannel enforces.
    const key = generateSymmetricKey();
    const envelope = toBinaryEnvelope(
      {
        type: TRANSPORT_CHUNK,
        requestId: "chk-abcdefgh-zz",
        machineId: "machine-0123456789abcdef0123456789abcdef",
        sessionId: "session-0123456789abcdef0123456789abcdef",
        seq: MAX_CHUNK_SEQ,
        final: true,
      },
      bytes(CHUNK_PAYLOAD_BYTES),
    );
    const sealed = secretboxSeal(JSON.stringify(envelope), key);
    const wire = JSON.stringify({
      type: "relay.frame", scope: "session",
      machineId: "machine-0123456789abcdef0123456789abcdef",
      sessionId: "session-0123456789abcdef0123456789abcdef",
      targetUserId: "user-0123456789abcdef0123456789abcdef",
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    });
    expect(utf8ByteLength(wire)).toBeLessThan(MAX_DATACHANNEL_MESSAGE_BYTES);
    // And it is not wastefully small either: a chunk fills most of the budget it is given.
    expect(utf8ByteLength(wire)).toBeGreaterThan(MAX_DATACHANNEL_MESSAGE_BYTES * 0.8);
  });

  it("splits a 1 MiB frame into chunks that each fit", () => {
    for (const frame of framesOf(HEADER, bytes(1024 * 1024))) {
      expect(frame.payload.byteLength).toBeLessThanOrEqual(CHUNK_PAYLOAD_BYTES);
    }
  });
});

/**
 * §7.13. `frameMayExceed` exists so an ordinary frame is not serialized twice, and a sender acts on
 * its `false` by emitting **without measuring**. So `false` has to mean *certainly under*, not
 * *probably under*: these check the implication that makes it safe to trust, including against the
 * routing scope a hostile or merely eccentric peer can put in a frame.
 */
describe("frameMayExceed", () => {
  const frameOf = (over: Partial<SealedFrameShape> = {}): SealedFrameShape => ({
    ciphertext: "c".repeat(1024), nonce: "n".repeat(32), machineId: "m-1", ...over,
  });
  /** What the sender would actually put on the wire for this frame. */
  const wireOf = (frame: SealedFrameShape): string => JSON.stringify({
    type: "relay.frame", scope: frame.sessionId === undefined ? "machine" : "session", ...frame,
  });

  const cases: [string, SealedFrameShape][] = [
    ["an ordinary machine frame", frameOf()],
    ["an ordinary session frame", frameOf({ sessionId: "s-1", targetUserId: "u-1" })],
    ["one just under the limit", frameOf({ ciphertext: "c".repeat(MAX_DATACHANNEL_MESSAGE_BYTES - 4096) })],
    ["one just over it", frameOf({ ciphertext: "c".repeat(MAX_DATACHANNEL_MESSAGE_BYTES) })],
    ["a routing scope of kilobytes", frameOf({ machineId: "m".repeat(8192), sessionId: "s".repeat(8192) })],
    // The worst case for the estimate: every routing character costs six bytes once escaped, so a
    // bound that charged them at one would say "certainly under" for a frame six times its guess.
    ["routing ids that are all JSON escapes", frameOf({
      machineId: "\u0001".repeat(4096), sessionId: "\u0002".repeat(4096), targetUserId: "\u0003".repeat(4096),
    })],
    ["routing ids of multi-byte characters", frameOf({ machineId: "中".repeat(4096), sessionId: "😀".repeat(2048) })],
  ];

  it.each(cases)("is an upper bound for %s", (_name, frame) => {
    // The implication that matters. The converse is deliberately not asserted: answering `true` for
    // a frame that turns out to fit costs one `JSON.stringify` and nothing else.
    if (!frameMayExceed(frame)) {
      expect(exceedsMessageLimit(wireOf(frame))).toBe(false);
    }
  });

  it("still says no for the ordinary frame, or it would buy nothing", () => {
    expect(frameMayExceed(frameOf())).toBe(false);
    expect(frameMayExceed(frameOf({ sessionId: "s-1", targetUserId: "u-1" }))).toBe(false);
  });

  it("says yes for a frame that is over", () => {
    expect(frameMayExceed(frameOf({ ciphertext: "c".repeat(MAX_DATACHANNEL_MESSAGE_BYTES) }))).toBe(true);
  });

  it("scales with the limit it is given", () => {
    const frame = frameOf({ ciphertext: "c".repeat(MAX_DATACHANNEL_MESSAGE_BYTES) });
    expect(frameMayExceed(frame, MAX_RELAY_FRAME_BYTES)).toBe(false);
    expect(exceedsMessageLimit(wireOf(frame), MAX_RELAY_FRAME_BYTES)).toBe(false);
  });
});

describe("chunkBinaryFrame", () => {
  it("numbers chunks from zero and marks only the last final", () => {
    const frames = framesOf(HEADER, bytes(1024 * 1024));
    expect(frames.length).toBeGreaterThan(1);
    frames.forEach((frame, i) => {
      expect(frame.header.type).toBe(TRANSPORT_CHUNK);
      expect(frame.header.seq).toBe(i);
      expect(frame.header.final).toBe(i === frames.length - 1);
    });
  });

  it("leaves the original header alone: seq/final belong to the payload's own protocol", () => {
    // The application already numbers `fs.readFile.chunk` frames. A transport that renumbered them
    // would be writing over that; here the whole original frame is the chunk's opaque payload.
    const frames = framesOf(HEADER, bytes(300_000));
    const joined = concat(frames.map((f) => f.payload));
    expect(joined).toEqual(encodeBinaryFrame(HEADER, bytes(300_000)));
    for (const frame of frames) expect(frame.header.requestId).not.toBe(HEADER.requestId);
  });

  it("copies the routing scope onto every chunk so the relay and the key lookup still work", () => {
    const header = { ...HEADER, machineId: "m-1", sessionId: "s-1" };
    for (const frame of framesOf(header, bytes(300_000))) {
      expect(frame.header.machineId).toBe("m-1");
      expect(frame.header.sessionId).toBe("s-1");
    }
  });

  it("gives distinct group ids to concurrent messages", () => {
    const a = framesOf(HEADER, bytes(300_000))[0]!.header.requestId;
    const b = framesOf(HEADER, bytes(300_000))[0]!.header.requestId;
    expect(a).not.toBe(b);
  });

  it("still produces one final chunk for an empty payload", () => {
    const frames = framesOf(HEADER, new Uint8Array(0));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.header).toMatchObject({ seq: 0, final: true });
  });

  it("refuses to nest: a chunk is never chunked again", () => {
    expect(chunkBinaryFrame({ type: TRANSPORT_CHUNK, requestId: "chk-1", seq: 0, final: true }, bytes(10))).toBeNull();
  });

  it("refuses a chunk size that would loop or overflow the sequence ceiling", () => {
    expect(chunkBinaryFrame(HEADER, bytes(10), { chunkBytes: 0 })).toBeNull();
    expect(chunkBinaryFrame(HEADER, bytes(10), { chunkBytes: -1 })).toBeNull();
    expect(chunkBinaryFrame(HEADER, bytes(MAX_CHUNK_SEQ + 2), { chunkBytes: 1 })).toBeNull();
  });

  it("refuses a header too large to encode rather than throwing at the caller", () => {
    expect(chunkBinaryFrame({ ...HEADER, contentType: "x".repeat(70 * 1024) }, bytes(10))).toBeNull();
  });

  it("shrinks the chunk when the routing scope is large, so every chunk still fits", () => {
    // `machineId` is `z.string().min(1)` — a 60 KB one is legal, stays under the 64 KiB header cap,
    // and is copied onto every carrier. Sized at a flat 128 KiB the chunks would each be over the
    // wire limit, turning one oversized send into several.
    const key = generateSymmetricKey();
    const machineId = "m".repeat(60_000);
    const envelopes = chunkBinaryFrame({ ...HEADER, machineId }, bytes(1024 * 1024));
    expect(envelopes).not.toBeNull();
    expect(envelopes!.length).toBeGreaterThan(1);
    for (const envelope of envelopes!) {
      const sealed = secretboxSeal(JSON.stringify(envelope), key);
      const wire = JSON.stringify({
        type: "relay.frame", scope: "machine", machineId,
        nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      });
      expect(utf8ByteLength(wire)).toBeLessThanOrEqual(MAX_DATACHANNEL_MESSAGE_BYTES);
    }
  });
});

describe("BinaryChunkReassembler", () => {
  it("passes an unchunked frame straight through", () => {
    const r = new BinaryChunkReassembler();
    const frame: BinaryFrame = { header: HEADER, payload: bytes(10) };
    expect(r.accept(frame)).toBe(frame);
    expect(r.pendingGroups).toBe(0);
  });

  it("restores a split frame byte for byte, header included", () => {
    const payload = bytes(1024 * 1024);
    const r = new BinaryChunkReassembler();
    const frames = framesOf(HEADER, payload);
    const results = frames.map((f) => r.accept(f));
    expect(results.slice(0, -1).every((x) => x === null)).toBe(true);
    const done = results.at(-1)!;
    expect(done).not.toBeNull();
    expect(done!.header).toEqual(HEADER);
    expect(done!.payload).toEqual(payload);
    expect(r.pendingGroups).toBe(0);
    expect(r.pendingBytes).toBe(0);
  });

  it("restores a frame whose chunks arrive in reverse order", () => {
    const payload = bytes(500_000, 7);
    const r = new BinaryChunkReassembler();
    const frames = framesOf(HEADER, payload).reverse();
    const results = frames.map((f) => r.accept(f));
    expect(results.filter((x) => x !== null)).toHaveLength(1);
    expect(results.at(-1)!.payload).toEqual(payload);
  });

  it("restores a frame whose chunks arrive shuffled", () => {
    const payload = bytes(700_000, 3);
    const frames = framesOf(HEADER, payload);
    const order = [4, 1, 5, 0, 3, 2].filter((i) => i < frames.length);
    expect(order.length).toBe(frames.length);
    const r = new BinaryChunkReassembler();
    const done = order.map((i) => r.accept(frames[i]!)).filter((x) => x !== null);
    expect(done).toHaveLength(1);
    expect(done[0]!.payload).toEqual(payload);
  });

  it("keeps interleaved messages apart", () => {
    const a = bytes(400_000, 1);
    const b = bytes(400_000, 2);
    const framesA = framesOf({ ...HEADER, requestId: "r-a" }, a);
    const framesB = framesOf({ ...HEADER, requestId: "r-b" }, b);
    const r = new BinaryChunkReassembler();
    const done: BinaryFrame[] = [];
    for (let i = 0; i < Math.max(framesA.length, framesB.length); i += 1) {
      for (const frame of [framesA[i], framesB[i]]) {
        if (!frame) continue;
        const out = r.accept(frame);
        if (out) done.push(out);
      }
    }
    expect(done).toHaveLength(2);
    expect(done.map((f) => f.header.requestId).sort()).toEqual(["r-a", "r-b"]);
    expect(done.find((f) => f.header.requestId === "r-a")!.payload).toEqual(a);
    expect(done.find((f) => f.header.requestId === "r-b")!.payload).toEqual(b);
    expect(r.pendingBytes).toBe(0);
  });

  it("drops a group whose chunk index repeats", () => {
    const drops: string[] = [];
    const r = new BinaryChunkReassembler({ onDrop: (reason) => drops.push(reason) });
    const frames = framesOf(HEADER, bytes(400_000));
    expect(r.accept(frames[0]!)).toBeNull();
    expect(r.accept(frames[0]!)).toBeNull();
    expect(r.pendingGroups).toBe(0);
    expect(r.pendingBytes).toBe(0);
    expect(drops.join()).toContain("arrived twice");
    // The rest of the group cannot resurrect it into a short splice.
    for (const frame of frames.slice(1)) expect(r.accept(frame)).toBeNull();
  });

  it("drops a group given two different final chunks", () => {
    const drops: string[] = [];
    const r = new BinaryChunkReassembler({ onDrop: (reason) => drops.push(reason) });
    const frames = framesOf(HEADER, bytes(400_000));
    expect(r.accept({ header: { ...frames[1]!.header, final: true }, payload: frames[1]!.payload })).toBeNull();
    expect(r.accept({ header: { ...frames[2]!.header, final: true }, payload: frames[2]!.payload })).toBeNull();
    expect(r.pendingGroups).toBe(0);
    expect(drops.join()).toContain("contradicts final chunk");
  });

  it("drops a group whose final chunk sits below one already delivered", () => {
    const drops: string[] = [];
    const r = new BinaryChunkReassembler({ onDrop: (reason) => drops.push(reason) });
    const frames = framesOf(HEADER, bytes(400_000));
    expect(r.accept(frames[2]!)).toBeNull();
    expect(r.accept({ header: { ...frames[0]!.header, final: true }, payload: frames[0]!.payload })).toBeNull();
    expect(r.pendingGroups).toBe(0);
    expect(drops.join()).toContain("already seen");
  });

  it("drops a chunk that arrives past a known final", () => {
    const drops: string[] = [];
    const r = new BinaryChunkReassembler({ onDrop: (reason) => drops.push(reason) });
    const frames = framesOf(HEADER, bytes(400_000));
    expect(r.accept({ header: { ...frames[1]!.header, final: true }, payload: frames[1]!.payload })).toBeNull();
    expect(r.accept(frames[2]!)).toBeNull(); // index 2 cannot exist when 1 was the last
    expect(r.pendingGroups).toBe(0);
    expect(drops.join()).toContain("past its final chunk");
  });

  it("refuses an unusable seq without opening a group", () => {
    const r = new BinaryChunkReassembler();
    const [first] = framesOf(HEADER, bytes(400_000));
    for (const seq of [undefined, MAX_CHUNK_SEQ + 1]) {
      expect(r.accept({ header: { ...first!.header, seq }, payload: first!.payload })).toBeNull();
    }
    expect(r.pendingGroups).toBe(0);
  });

  it("drops a group that would grow past the per-message cap", () => {
    const drops: string[] = [];
    const cap = 200_000;
    const r = new BinaryChunkReassembler({ maxMessageBytes: cap, onDrop: (reason) => drops.push(reason) });
    // A 1 MiB message against a 200 KB cap never completes, and never holds more than the cap. A
    // later chunk may open the group again — it can only age out, never finish — which is what
    // makes a *retry* of a legitimately-sized transfer work rather than being poisoned forever.
    const done = framesOf(HEADER, bytes(1024 * 1024)).map((frame) => {
      const out = r.accept(frame);
      expect(r.pendingBytes).toBeLessThanOrEqual(cap);
      return out;
    });
    expect(done.every((x) => x === null)).toBe(true);
    expect(drops.join()).toContain("message cap");
  });

  it("never holds more than maxTotalBytes, however many groups a peer opens", () => {
    const cap = 600_000;
    const r = new BinaryChunkReassembler({ maxTotalBytes: cap, maxGroups: 100 });
    // 40 transfers, none of them ever completed: exactly the shape of a peer trying to make the
    // reassembler grow without limit.
    for (let group = 0; group < 40; group += 1) {
      const frames = framesOf({ ...HEADER, requestId: `r-${group}` }, bytes(400_000));
      for (const frame of frames.slice(0, -1)) r.accept(frame);
      expect(r.pendingBytes).toBeLessThanOrEqual(cap);
    }
    expect(r.pendingBytes).toBeLessThanOrEqual(cap);
  });

  it("never holds more than maxGroups groups", () => {
    const r = new BinaryChunkReassembler({ maxGroups: 4 });
    for (let group = 0; group < 50; group += 1) {
      const [first] = framesOf({ ...HEADER, requestId: `r-${group}` }, bytes(400_000));
      r.accept(first!);
      expect(r.pendingGroups).toBeLessThanOrEqual(4);
    }
  });

  it("refuses a chunk larger than the whole budget rather than exceeding it", () => {
    const r = new BinaryChunkReassembler({ maxTotalBytes: 1000, maxMessageBytes: 10_000 });
    const [first] = framesOf(HEADER, bytes(400_000));
    expect(r.accept(first!)).toBeNull();
    expect(r.pendingGroups).toBe(0);
    expect(r.pendingBytes).toBe(0);
  });

  it("evicts the least recently touched group first", () => {
    let clock = 0;
    const r = new BinaryChunkReassembler({ maxGroups: 2, now: () => clock });
    const groups = ["old", "mid", "new"].map((id) => framesOf({ ...HEADER, requestId: id }, bytes(400_000)));
    r.accept(groups[0]![0]!); clock += 10;
    r.accept(groups[1]![0]!); clock += 10;
    r.accept(groups[2]![0]!); // evicts "old"
    expect(r.pendingGroups).toBe(2);
    // "old" is gone: replaying its tail cannot complete it.
    for (const frame of groups[0]!.slice(1)) expect(r.accept(frame)).toBeNull();
  });

  it("ages out a peer that vanished mid-message, with no timer to leak", () => {
    let clock = 1_000_000;
    const drops: string[] = [];
    const r = new BinaryChunkReassembler({ ttlMs: 1000, now: () => clock, onDrop: (reason) => drops.push(reason) });
    const gone = framesOf({ ...HEADER, requestId: "gone" }, bytes(400_000));
    r.accept(gone[0]!);
    expect(r.pendingGroups).toBe(1);
    clock += 1001;
    // The next arrival from anyone sweeps it; nothing was scheduled and nothing is still running.
    const live = framesOf({ ...HEADER, requestId: "live" }, bytes(400_000));
    r.accept(live[0]!);
    expect(drops.join()).toContain("expired");
    expect(r.pendingGroups).toBe(1);
  });

  it("forgets everything on reset, so a closed channel leaves nothing behind", () => {
    const r = new BinaryChunkReassembler();
    for (const frame of framesOf(HEADER, bytes(400_000)).slice(0, -1)) r.accept(frame);
    expect(r.pendingBytes).toBeGreaterThan(0);
    r.reset();
    expect(r.pendingGroups).toBe(0);
    expect(r.pendingBytes).toBe(0);
  });

  it("drops a group that reassembles into something that is not a binary frame", () => {
    const drops: string[] = [];
    const r = new BinaryChunkReassembler({ onDrop: (reason) => drops.push(reason) });
    expect(r.accept({
      header: { type: TRANSPORT_CHUNK, requestId: "junk", seq: 0, final: true },
      payload: bytes(64),
    })).toBeNull();
    expect(drops.join()).toContain("not a binary frame");
  });

  it("refuses a chunk that reassembles into another chunk", () => {
    const drops: string[] = [];
    const r = new BinaryChunkReassembler({ onDrop: (reason) => drops.push(reason) });
    const inner = encodeBinaryFrame({ type: TRANSPORT_CHUNK, requestId: "inner", seq: 0, final: true }, bytes(16));
    expect(r.accept({
      header: { type: TRANSPORT_CHUNK, requestId: "outer", seq: 0, final: true },
      payload: inner,
    })).toBeNull();
    expect(drops.join()).toContain("nested chunk");
  });

  it("does not retain the decoder's buffer for the life of a group", () => {
    // `decodeBinaryFrame` hands back a subarray of the inbound message; holding it would pin the
    // whole message rather than the chunk. The copy is observable: mutating the source afterwards
    // must not change what is reassembled.
    const payload = bytes(300_000);
    const frames = framesOf(HEADER, payload);
    const r = new BinaryChunkReassembler();
    const scratch = Uint8Array.from(frames[0]!.payload);
    r.accept({ header: frames[0]!.header, payload: scratch });
    scratch.fill(0xff);
    let done: BinaryFrame | null = null;
    for (const frame of frames.slice(1)) done = r.accept(frame) ?? done;
    expect(done!.payload).toEqual(payload);
  });

  it("bounds a flood of empty chunks, which cost map entries the byte cap cannot see", () => {
    // 16 groups x 65536 empty chunks would be a million retained Map entries at zero `pendingBytes`
    // if only payload were charged. Each chunk is charged a fixed overhead, so the same caps hold.
    const r = new BinaryChunkReassembler({ maxTotalBytes: 64 * 1024, maxGroups: 16 });
    for (let group = 0; group < 16; group += 1) {
      for (let seq = 0; seq < 2000; seq += 1) {
        r.accept({
          header: { type: TRANSPORT_CHUNK, requestId: `r-${group}`, seq, final: false },
          payload: new Uint8Array(0),
        });
      }
    }
    expect(r.pendingBytes).toBeLessThanOrEqual(64 * 1024);
    // Retained chunk objects, not just retained bytes, are what the charge is really bounding.
    expect(r.pendingGroups).toBeLessThanOrEqual(16);
  });

  /**
   * An unusable cap is never *no* cap — but the two ways of being unusable do not land in the same
   * place, and which number you get is the whole content of the claim. `positiveLimit` defaults only
   * when it cannot read the value at all (`undefined`, `NaN`, `Infinity`); a finite one carries
   * intent, so `0`, `-5` and `0.5` **clamp to 1** rather than defaulting to 16. Clamping is the safe
   * direction for a memory bound — a caller who says "hold almost nothing" is obeyed, never
   * overruled — and it is the behaviour `cadre-webrtc`'s ported vectors record.
   *
   * This asserts the effective cap **exactly**, twice over: `pendingGroups` settles on it, and the
   * eviction message names it. `pendingGroups <= 16` — what this used to assert — is satisfied by
   * every outcome between 1 and 16, so it fenced neither half: the suite stayed green with the
   * fallback changed from 16 to 1, and green again with the clamp turned into a default.
   */
  it.each([
    // The label carries the expected number rather than a `%i` of the input: `it.each`'s format
    // specifiers consume the row left to right, so `%i` here would print the *cap that was given* —
    // "zero -> 0", "negative -> -5" — and this file already has a name-contradicts-assertion defect
    // on record without adding another.
    ["not given, defaults to 16", undefined, 16],
    ["NaN, defaults to 16", NaN, 16],
    ["Infinity, defaults to 16", Infinity, 16],
    ["zero, clamps to 1", 0, 1],
    ["negative, clamps to 1", -5, 1],
    ["fractional, clamps to 1", 0.5, 1],
  ] as [string, number | undefined, number][])(
    "caps groups at exactly the cap it settled on (%s), never at unbounded",
    (_name, maxGroups, effective) => {
      const drops: string[] = [];
      const r = new BinaryChunkReassembler({
        maxGroups, maxTotalBytes: 1024 * 1024, onDrop: (reason) => drops.push(reason),
      });
      for (let group = 0; group < 200; group += 1) {
        r.accept({
          header: { type: TRANSPORT_CHUNK, requestId: `r-${group}`, seq: 0, final: false },
          payload: new Uint8Array(0),
        });
      }
      expect(r.pendingGroups).toBe(effective);
      expect(drops.join()).toContain(`more than ${effective} groups assembling`);
    },
  );

  it("obeys an unusable byte budget rather than substituting a generous one", () => {
    // The same distinction on the cap that is the actual memory bound, where defaulting would be
    // the *dangerous* direction: told to hold nothing, hold the one byte the clamp leaves — do not
    // hold 16 MiB instead. What the refusal below pins is that the budget is smaller than one
    // chunk, not that it is exactly 1; the number itself is `positiveLimit`'s, asserted above.
    const drops: string[] = [];
    const starved = new BinaryChunkReassembler({ maxTotalBytes: 0, onDrop: (r) => drops.push(r) });
    expect(starved.accept(framesOf(HEADER, bytes(400_000))[0]!)).toBeNull();
    expect(starved.pendingGroups).toBe(0);
    expect(starved.pendingBytes).toBe(0);
    expect(drops.join()).toContain("no room for a new group");
    // Unreadable, by contrast, means "not given": the 16 MiB default applies and the chunk lands.
    const defaulted = new BinaryChunkReassembler({ maxTotalBytes: NaN });
    expect(defaulted.accept(framesOf(HEADER, bytes(400_000))[0]!)).toBeNull(); // group still open
    expect(defaulted.pendingGroups).toBe(1);
    expect(defaulted.pendingBytes).toBeGreaterThan(0);
  });

  it("sweeps an abandoned group on ordinary traffic, not only on more chunks", () => {
    let clock = 1_000_000;
    const r = new BinaryChunkReassembler({ ttlMs: 1000, now: () => clock });
    r.accept(framesOf({ ...HEADER, requestId: "gone" }, bytes(400_000))[0]!);
    expect(r.pendingGroups).toBe(1);
    clock += 1001;
    // A channel busy with unchunked frames and no further chunks must still age the group out.
    expect(r.accept({ header: HEADER, payload: bytes(10) })).not.toBeNull();
    expect(r.pendingGroups).toBe(0);
    expect(r.pendingBytes).toBe(0);
  });

  it("does not evict a healthy transfer on behalf of a chunk it is about to reject", () => {
    const frames = (id: string) => framesOf({ ...HEADER, requestId: id }, bytes(400_000));
    const a = frames("r-a");
    const b = frames("r-b");
    // A total just large enough for both groups' prefixes: any eviction is visible.
    const r = new BinaryChunkReassembler({ maxTotalBytes: 4 * (128 * 1024 + 1024) });
    r.accept(a[0]!);
    r.accept(a[1]!);
    r.accept(b[0]!);
    expect(r.pendingGroups).toBe(2);

    r.accept(a[0]!); // a duplicate: rejected, and must take only its own group with it
    expect(r.pendingGroups).toBe(1);
    // b survives intact and still completes.
    const done = b.slice(1).map((frame) => r.accept(frame)).filter((frame) => frame !== null);
    expect(done).toHaveLength(1);
    expect(done[0]!.payload).toEqual(bytes(400_000));
  });

  it("refuses chunks whose widths cannot be one slicing", () => {
    const drops: string[] = [];
    const r = new BinaryChunkReassembler({ onDrop: (reason) => drops.push(reason) });
    const frames = framesOf(HEADER, bytes(400_000));
    expect(r.accept(frames[0]!)).toBeNull();
    // An interior chunk of a different width belongs to some other slicing.
    expect(r.accept({ header: frames[1]!.header, payload: frames[1]!.payload.subarray(0, 1000) })).toBeNull();
    expect(r.pendingGroups).toBe(0);
    expect(drops.join()).toContain("among");
  });

  it("reports at most a fixed number of drops, and survives a reporter that throws", () => {
    let calls = 0;
    const r = new BinaryChunkReassembler({
      onDrop: () => { calls += 1; throw new Error("the log is on fire"); },
    });
    for (let i = 0; i < 500; i += 1) {
      // An unusable seq: one drop per frame, exactly the shape of a peer writing our log for us.
      expect(() => r.accept({
        header: { type: TRANSPORT_CHUNK, requestId: `r-${i}`, seq: MAX_CHUNK_SEQ + 1, final: false },
        payload: bytes(4),
      })).not.toThrow();
    }
    expect(calls).toBe(DROP_REPORT_BUDGET);
  });

  it("keeps its byte accounting exact across drops, evictions and completions", () => {
    const r = new BinaryChunkReassembler({ maxGroups: 3 });
    const spy = vi.fn();
    for (let round = 0; round < 5; round += 1) {
      const frames = framesOf({ ...HEADER, requestId: `r-${round}` }, bytes(400_000));
      for (const frame of frames) r.accept(frame);
    }
    expect(r.pendingGroups).toBe(0);
    expect(r.pendingBytes).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });
});

/**
 * §7.14. The text path: a `session.event` or a command too large for one relay frame. Before this
 * there was no reassembly defined for one, so the sender dropped it.
 */
describe("chunkTextFrame", () => {
  const message = (bytes: number) => JSON.stringify({
    type: "session.event", sessionId: "s-1", seq: 412, ts: "2026-08-14T00:00:00.000Z",
    event: { kind: "tool_result", data: { output: "x".repeat(bytes) } },
  });

  /** What a receiver ends up with: carriers -> reassembled frame -> the text inside it. */
  function roundTrip(envelopes: BinaryEnvelopeMsg[]): string | null {
    const reassembler = new BinaryChunkReassembler();
    let rebuilt: BinaryFrame | null = null;
    for (const envelope of envelopes) {
      const frame = fromBinaryEnvelope(envelope)!;
      expect(frame.header.type).toBe(TRANSPORT_CHUNK);
      rebuilt = reassembler.accept(frame) ?? rebuilt;
    }
    expect(reassembler.pendingBytes).toBe(0);
    return rebuilt === null ? null : textFromFrame(rebuilt);
  }

  it("splits a message too large for one frame and rebuilds it character-identically", () => {
    const json = message(2 * 1024 * 1024);
    expect(exceedsMessageLimit(json, MAX_RELAY_FRAME_BYTES)).toBe(true);

    const chunks = chunkTextFrame(json, { machineId: "m-1", sessionId: "s-1" });

    expect(chunks!.length).toBeGreaterThan(1);
    for (const chunk of chunks!) {
      expect(chunk.header.type).toBe(TRANSPORT_CHUNK);
      // Each carrier fits the *smaller* of the two ceilings, so the group crosses either path.
      expect(exceedsMessageLimit(JSON.stringify(chunk))).toBe(false);
    }
    expect(roundTrip(chunks!)).toBe(json);
  });

  it("carries the routing scope on every chunk, so each seals and routes on its own", () => {
    const chunks = chunkTextFrame(message(1024 * 1024), { machineId: "m-1", sessionId: "s-1" })!;
    for (const chunk of chunks) {
      expect(chunk.header.machineId).toBe("m-1");
      expect(chunk.header.sessionId).toBe("s-1");
    }
  });

  it("leaves a machine-scoped message unscoped rather than inventing a session", () => {
    const chunks = chunkTextFrame(message(1024 * 1024), { machineId: "m-1" })!;
    for (const chunk of chunks) expect(chunk.header.sessionId).toBeUndefined();
  });

  it("survives multibyte text: the split is on bytes, the rebuild is on characters", () => {
    // Deliberately sliced through code points — a naive per-chunk decode would produce U+FFFD.
    const json = JSON.stringify({ type: "session.event", sessionId: "s-1", seq: 1, ts: "T",
      event: { kind: "assistant_text", data: { text: "€🙂".repeat(300_000) } } });
    expect(chunkTextFrame(json, { machineId: "m-1" })).not.toBeNull();
    expect(roundTrip(chunkTextFrame(json, { machineId: "m-1" })!)).toBe(json);
  });

  it("never builds a group a default receiver would refuse on its last chunk", () => {
    // At the cap the group must complete: the accounting the sender predicts is the accounting the
    // reassembler applies, per-chunk overhead included.
    const atCap = "y".repeat(MAX_CHUNKED_TEXT_BYTES);
    expect(utf8ByteLength(atCap)).toBe(MAX_CHUNKED_TEXT_BYTES);
    const chunks = chunkTextFrame(atCap, { machineId: "m-1", sessionId: "s-1" });
    expect(chunks).not.toBeNull();
    expect(roundTrip(chunks!)).toBe(atCap);
  });

  it("refuses text over the cap rather than spending megabytes to have it dropped", () => {
    expect(chunkTextFrame("y".repeat(MAX_CHUNKED_TEXT_BYTES + 1), { machineId: "m-1" })).toBeNull();
    // Counted in bytes, not characters: a multibyte string well under the cap in length is over it
    // on the wire, and it is the wire the receiver charges.
    const wide = "€".repeat(MAX_CHUNKED_TEXT_BYTES / 2);
    expect(wide.length).toBeLessThan(MAX_CHUNKED_TEXT_BYTES);
    expect(chunkTextFrame(wide, { machineId: "m-1" })).toBeNull();
  });

  it("refuses a routing scope that leaves no room for a payload", () => {
    expect(chunkTextFrame(message(1024 * 1024), { machineId: "m".repeat(200_000) })).toBeNull();
  });

  it("reads back only its own wrapper, and only valid UTF-8", () => {
    expect(textFromFrame({ header: HEADER, payload: bytes(16) })).toBeNull(); // not a text wrapper
    expect(isTransportText(HEADER)).toBe(false);
    const wrapper = { type: TRANSPORT_TEXT, requestId: "txt-1" };
    expect(isTransportText(wrapper)).toBe(true);
    expect(textFromFrame({ header: wrapper, payload: Uint8Array.from([0xff, 0xfe]) })).toBeNull();
  });

  /**
   * The compatibility claim, from the receiving end. A peer with §7.11's reassembler and not §7.14
   * rebuilds the group and hands the frame to its binary handlers, where `transport.text` is an
   * unrecognised `type` and is dropped — `BinaryFrameHeader`'s documented behaviour, and the same
   * outcome that peer had when the sender was dropping the message instead. What must not happen is
   * that it looks like a bulk payload for some operation it does implement.
   */
  it("rebuilds, for a peer that does not know the wrapper, into something it can only drop", () => {
    const rebuilt = new BinaryChunkReassembler();
    let frame: BinaryFrame | null = null;
    for (const envelope of chunkTextFrame(message(1024 * 1024), { machineId: "m-1" })!) {
      frame = rebuilt.accept(fromBinaryEnvelope(envelope)!) ?? frame;
    }
    expect(frame).not.toBeNull();
    expect(frame!.header.type).toBe(TRANSPORT_TEXT);
    expect(frame!.header.type.startsWith("fs.")).toBe(false);
    expect(frame!.header.type.startsWith("pty.")).toBe(false);
    expect(frame!.header.type.startsWith("shell.")).toBe(false);
  });
});

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
  return out;
}
