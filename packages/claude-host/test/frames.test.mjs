/**
 * The frame codec, against the Rust reader it must agree with.
 *
 * These are the tests that would catch the two processes drifting: the framing is shared code on
 * one side of the pipe and a re-implementation on the other, so the byte layout is asserted here
 * rather than assumed.
 */

import { describe, expect, it } from "vitest";
import { FrameReader, MAX_JSON_BYTES, encodeFrame, writeFrame } from "../src/frames.mjs";

/** What `cadre_plugin_ipc::Frame::encode` produces for the same head: header, then json, then blob. */
function rustBytes(head, blob = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(head), "utf8");
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32BE(json.length, 0);
  header.writeUInt32BE(blob.length, 4);
  return Buffer.concat([header, json, blob]);
}

describe("the frame codec", () => {
  it("lays a frame out exactly as the Rust reader expects", () => {
    const head = { op: "host/start", executable: "/usr/bin/claude" };
    expect(encodeFrame(head).equals(rustBytes(head))).toBe(true);
  });

  it("round-trips a frame through the reader", () => {
    const head = { op: "host/event", message: { type: "assistant" } };
    const [frame] = new FrameReader().push(encodeFrame(head));
    expect(frame.head).toEqual(head);
    expect(frame.blob.length).toBe(0);
  });

  it("carries the blob half even though nothing sends one yet", () => {
    // The Rust reader is shared, so the frame shape is the shared one. A head-only frame would be
    // a different frame and the two ends would stop agreeing the day something does send a blob.
    const blob = Buffer.from([1, 2, 3, 4]);
    const [frame] = new FrameReader().push(encodeFrame({ op: "x" }, blob));
    expect(frame.head).toEqual({ op: "x" });
    expect([...frame.blob]).toEqual([1, 2, 3, 4]);
  });

  it("takes two frames out of one chunk, and one frame out of two chunks", () => {
    const a = encodeFrame({ n: 1 });
    const b = encodeFrame({ n: 2 });
    const reader = new FrameReader();
    // Both at once.
    expect(reader.push(Buffer.concat([a, b])).map((f) => f.head.n)).toEqual([1, 2]);
    // And split across the header, which is where an offset error would show.
    const reader2 = new FrameReader();
    expect(reader2.push(a.subarray(0, 5))).toEqual([]);
    expect(reader2.push(a.subarray(5)).map((f) => f.head.n)).toEqual([1]);
  });

  it("refuses a length prefix over the ceiling instead of allocating it", () => {
    /*
      The interesting failure of a length-prefixed reader is not a wrong answer — it is a correct
      answer reached after reserving whatever the prefix said. So the check is on the *prefix*,
      before a buffer exists, and it is a hard error rather than a skip: a peer that sent one is
      not a peer to keep reading from.
    */
    const header = Buffer.allocUnsafe(8);
    header.writeUInt32BE(MAX_JSON_BYTES + 1, 0);
    header.writeUInt32BE(0, 4);
    expect(() => new FrameReader().push(header)).toThrow(/over the .* ceiling/);
  });

  it("refuses to encode a head over the ceiling", () => {
    // The same bound on the way out, so this side cannot generate a frame its peer must hang up on.
    const huge = { text: "x".repeat(MAX_JSON_BYTES + 1) };
    expect(() => encodeFrame(huge)).toThrow(/over the .* ceiling/);
  });

  it("writes one frame per call, so two sends cannot interleave", () => {
    const written = [];
    writeFrame({ write: (buf) => written.push(buf) }, { op: "a" });
    writeFrame({ write: (buf) => written.push(buf) }, { op: "b" });
    // One buffer per frame: a write split across several would let a concurrent send land between.
    expect(written).toHaveLength(2);
    const reader = new FrameReader();
    expect(reader.push(Buffer.concat(written)).map((f) => f.head.op)).toEqual(["a", "b"]);
  });
});
