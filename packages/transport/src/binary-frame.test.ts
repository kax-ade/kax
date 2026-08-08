import { describe, it, expect } from "vitest";
import type { BinaryFrameHeaderMsg } from "@cadre/protocol";
import {
  BINARY_FRAME_MAGIC, BINARY_FRAME_PREFIX_BYTES, MAX_HEADER_BYTES,
  base64Decode, base64Encode, decodeBinaryFrame, encodeBinaryFrame, fromBinaryEnvelope,
  isBinaryFrame, toBinaryEnvelope, toBytes, toBytesAsync,
} from "./binary-frame.js";

const HEADER: BinaryFrameHeaderMsg = { type: "fs.readFile.chunk", requestId: "r-1", seq: 0, final: true };

function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

describe("binary frame layout", () => {
  it("round-trips header and payload byte-for-byte", () => {
    const payload = bytes(0, 1, 2, 253, 254, 255);
    const frame = decodeBinaryFrame(encodeBinaryFrame(HEADER, payload));
    expect(frame?.header).toEqual(HEADER);
    expect([...(frame?.payload ?? [])]).toEqual([...payload]);
  });

  it("puts the magic first and the header length in big-endian uint32", () => {
    const encoded = encodeBinaryFrame(HEADER, bytes(9, 9));
    expect([...encoded.subarray(0, 4)]).toEqual([...BINARY_FRAME_MAGIC]);
    const headerJson = JSON.stringify(HEADER);
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    expect(view.getUint32(4, false)).toBe(headerJson.length); // big-endian, ASCII header
    expect(view.getUint32(4, true)).not.toBe(headerJson.length); // and *not* little-endian
    expect(encoded.byteLength).toBe(BINARY_FRAME_PREFIX_BYTES + headerJson.length + 2);
  });

  it("survives a 10 MiB payload unchanged", () => {
    const payload = new Uint8Array(10 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 4093) payload[i] = i % 251;
    const frame = decodeBinaryFrame(encodeBinaryFrame(HEADER, payload));
    expect(frame?.payload.byteLength).toBe(payload.byteLength);
    for (let i = 0; i < payload.length; i += 4093) expect(frame?.payload[i]).toBe(payload[i]);
  });

  it("handles an empty payload", () => {
    const frame = decodeBinaryFrame(encodeBinaryFrame(HEADER, new Uint8Array(0)));
    expect(frame?.payload.byteLength).toBe(0);
  });

  it("does not mistake a payload that itself starts with the magic", () => {
    const payload = new Uint8Array([...BINARY_FRAME_MAGIC, 0, 0, 0, 0, 1, 2, 3]);
    const frame = decodeBinaryFrame(encodeBinaryFrame(HEADER, payload));
    expect([...(frame?.payload ?? [])]).toEqual([...payload]);
  });
});

describe("binary frame rejection", () => {
  const good = encodeBinaryFrame(HEADER, bytes(1, 2, 3));

  it("drops rather than throws on every malformed shape", () => {
    expect(decodeBinaryFrame(new Uint8Array(0))).toBeNull();
    expect(decodeBinaryFrame(bytes(1, 2, 3))).toBeNull(); // too short
    const wrongMagic = good.slice();
    wrongMagic[0] = 0x58;
    expect(decodeBinaryFrame(wrongMagic)).toBeNull();
    expect(decodeBinaryFrame(good.subarray(0, good.byteLength - 20))).toBeNull(); // truncated header
  });

  it("refuses an oversized declared header without allocating for it", () => {
    const bogus = good.slice();
    new DataView(bogus.buffer, bogus.byteOffset, bogus.byteLength).setUint32(4, MAX_HEADER_BYTES + 1);
    expect(decodeBinaryFrame(bogus)).toBeNull();
  });

  it("refuses a header that is not valid JSON, and one the schema rejects", () => {
    const headerLen = JSON.stringify(HEADER).length;
    const notJson = encodeBinaryFrame(HEADER, bytes(1));
    notJson[BINARY_FRAME_PREFIX_BYTES + headerLen - 1] = 0x2c; // closing "}" -> "," : unterminated
    expect(decodeBinaryFrame(notJson)).toBeNull();

    const headerless = JSON.stringify({ requestId: "r-1" }); // no `type`
    const encoded = new Uint8Array(BINARY_FRAME_PREFIX_BYTES + headerless.length);
    encoded.set(BINARY_FRAME_MAGIC, 0);
    new DataView(encoded.buffer).setUint32(4, headerless.length);
    encoded.set(new TextEncoder().encode(headerless), BINARY_FRAME_PREFIX_BYTES);
    expect(decodeBinaryFrame(encoded)).toBeNull();
  });

  it("refuses to encode a header over the cap", () => {
    expect(() => encodeBinaryFrame({ ...HEADER, contentType: "x".repeat(MAX_HEADER_BYTES) }, new Uint8Array(0)))
      .toThrow(/over the/);
  });

  it("isBinaryFrame is a cheap pre-filter that agrees with the decoder", () => {
    expect(isBinaryFrame(good)).toBe(true);
    expect(isBinaryFrame(new TextEncoder().encode('{"type":"session.list"}'))).toBe(false);
    expect(isBinaryFrame(bytes(0x43))).toBe(false);
  });
});

describe("toBytes — the shapes runtimes actually deliver", () => {
  it("passes a Uint8Array (and a Node Buffer) through", () => {
    const view = bytes(1, 2, 3);
    expect(toBytes(view)).toBe(view);
    expect([...(toBytes(Buffer.from([4, 5, 6])) ?? [])]).toEqual([4, 5, 6]);
  });

  it("wraps an ArrayBuffer (browser binaryType='arraybuffer')", () => {
    const buffer = Uint8Array.from([7, 8]).buffer;
    expect([...(toBytes(buffer) ?? [])]).toEqual([7, 8]);
  });

  it("concatenates a Buffer[] (ws fragment delivery)", () => {
    expect([...(toBytes([Buffer.from([1, 2]), Buffer.from([3])]) ?? [])]).toEqual([1, 2, 3]);
  });

  it("respects byteOffset on a view into a larger buffer", () => {
    const backing = Uint8Array.from([9, 9, 1, 2, 3]);
    const view = new Uint8Array(backing.buffer, 2, 3);
    expect([...(toBytes(view) ?? [])]).toEqual([1, 2, 3]);
  });

  it("returns null for anything else", () => {
    expect(toBytes("text")).toBeNull();
    expect(toBytes(undefined)).toBeNull();
  });

  it("reads a Blob asynchronously (browser default binaryType)", async () => {
    const blobLike = { arrayBuffer: async () => Uint8Array.from([5, 6, 7]).buffer };
    expect([...((await toBytesAsync(blobLike)) ?? [])]).toEqual([5, 6, 7]);
  });
});

describe("text-transport envelope", () => {
  it("round-trips through base64 byte-for-byte", () => {
    const payload = Uint8Array.from({ length: 1024 }, (_, i) => (i * 7) % 256);
    const envelope = toBinaryEnvelope(HEADER, payload);
    expect(envelope.type).toBe("binary.frame");
    const back = fromBinaryEnvelope(envelope);
    expect(back?.header).toEqual(HEADER);
    expect([...(back?.payload ?? [])]).toEqual([...payload]);
  });

  it("round-trips an empty payload", () => {
    expect(fromBinaryEnvelope(toBinaryEnvelope(HEADER, new Uint8Array(0)))?.payload.byteLength).toBe(0);
  });

  it("rejects a payload that is not base64 rather than silently truncating", () => {
    expect(fromBinaryEnvelope({ type: "binary.frame", header: HEADER, payloadB64: "not base64!" })).toBeNull();
    expect(fromBinaryEnvelope({ type: "binary.frame", header: HEADER, payloadB64: "AQI" })).toBeNull(); // bad length
  });

  it("base64 helpers agree with Node's", () => {
    const payload = Uint8Array.from([0, 1, 250, 255]);
    expect(base64Encode(payload)).toBe(Buffer.from(payload).toString("base64"));
    expect([...(base64Decode("AAH6/w==") ?? [])]).toEqual([...payload]);
  });

  it("applies the length rule before the runtime, so Node and a browser agree", () => {
    // `atob` accepts unpadded input and `Buffer.from` truncates at the first bad byte; leaving the
    // check to the runtime made the same string decode in Node and fail in a webview.
    for (const nonCanonical of ["YQ", "YQ=", "AAH6/", "A"]) {
      expect(base64Decode(nonCanonical)).toBeNull();
    }
    expect(base64Decode("YQ==")).not.toBeNull(); // the padded form of the same byte is fine
  });

  it("rejects a header that is not valid UTF-8 instead of repairing it", () => {
    const header = new TextEncoder().encode(JSON.stringify({ type: "x", requestId: "r" }));
    const frame = new Uint8Array(BINARY_FRAME_PREFIX_BYTES + header.byteLength);
    frame.set(BINARY_FRAME_MAGIC, 0);
    new DataView(frame.buffer).setUint32(4, header.byteLength);
    frame.set(header, BINARY_FRAME_PREFIX_BYTES);
    // A lone continuation byte inside the JSON string: U+FFFD under a lenient decoder.
    frame[BINARY_FRAME_PREFIX_BYTES + 10] = 0x80;
    expect(decodeBinaryFrame(frame)).toBeNull();
  });
});
