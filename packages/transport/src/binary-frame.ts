import { BinaryFrameHeader, type BinaryEnvelopeMsg, type BinaryFrameHeaderMsg } from "@cadre/protocol";

/**
 * # CADRE binary frame, layout v1
 *
 * A WebSocket *binary* message (or a WebRTC data-channel binary message). Text frames are
 * unchanged and unaffected: this is a second, additive frame type that a peer distinguishes by the
 * transport's own text/binary flag, never by sniffing content.
 *
 * ```text
 *  byte:  0    1    2    3   4        7   8            8+H-1   8+H          N-1
 *        +----+----+----+----+---------+---+--------------+---+---------------+
 *        | 'C'| 'D'| 'R'| '1'|  headerLen  |  header JSON     |    payload    |
 *        | 43 | 44 | 52 | 31 |  uint32 BE  |  UTF-8, H bytes  |  opaque bytes |
 *        +----+----+----+----+---------+---+--------------+---+---------------+
 *          \_______________/  \_________/   \______________/   \_____________/
 *              magic (4)        length (4)      header (H)       N - 8 - H
 * ```
 *
 * - **Magic** — the four ASCII bytes `CDR1`. `1` is the *framing* version and is bumped only if
 *   this layout changes; it is deliberately **not** `PROTOCOL_VERSION`, which versions message
 *   semantics. A frame that does not start with the magic is dropped, which keeps a stray binary
 *   message from some other speaker on the port from being interpreted as ours.
 * - **headerLen** — uint32, **big-endian** (network byte order, as every other length on the wire
 *   is; `DataView.getUint32(offset)` defaults to big-endian, so the code reads the way the spec
 *   does). Counts header bytes only, never the magic, the length field, or the payload.
 * - **header** — UTF-8 JSON, validated against `BinaryFrameHeader`. Capped at
 *   {@link MAX_HEADER_BYTES} so a bogus length cannot make a decoder allocate.
 * - **payload** — everything after the header, byte-exact and never parsed. Its length is implied:
 *   WebSocket messages and data-channel messages are already length-delimited, so a trailing
 *   length field would only be a second source of truth to disagree with.
 *
 * Why not JSON-with-base64: measured on this machine, a 10 MiB payload costs 28.8 ms as
 * base64-in-JSON against 11.1 ms as a raw binary frame (direct `readFile` is 4.9 ms). See
 * `docs/superpowers/specs/2026-08-08-runtime-transport-distribution-decisions.md` §2.1.
 */
export const BINARY_FRAME_MAGIC = Uint8Array.from([0x43, 0x44, 0x52, 0x31]); // "CDR1"

/** Bytes before the header: 4 magic + 4 length. */
export const BINARY_FRAME_PREFIX_BYTES = 8;

/**
 * Ceiling on the JSON header. 64 KiB is thousands of times any real header and small enough that a
 * corrupt or hostile `headerLen` cannot be used to make a decoder allocate.
 */
export const MAX_HEADER_BYTES = 64 * 1024;

export interface BinaryFrame {
  header: BinaryFrameHeaderMsg;
  payload: Uint8Array;
}

const encoder = new TextEncoder();
/** `fatal` so a header that is not valid UTF-8 is *rejected* rather than silently repaired with
 *  U+FFFD into something the schema might then accept. */
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Build a binary frame. The payload is copied once, into the output buffer, and never inspected. */
export function encodeBinaryFrame(header: BinaryFrameHeaderMsg, payload: Uint8Array): Uint8Array {
  const headerBytes = encoder.encode(JSON.stringify(header));
  if (headerBytes.byteLength > MAX_HEADER_BYTES) {
    throw new Error(`binary frame header is ${headerBytes.byteLength} bytes, over the ${MAX_HEADER_BYTES} limit`);
  }
  const out = new Uint8Array(BINARY_FRAME_PREFIX_BYTES + headerBytes.byteLength + payload.byteLength);
  out.set(BINARY_FRAME_MAGIC, 0);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(4, headerBytes.byteLength); // big-endian
  out.set(headerBytes, BINARY_FRAME_PREFIX_BYTES);
  out.set(payload, BINARY_FRAME_PREFIX_BYTES + headerBytes.byteLength);
  return out;
}

/**
 * Parse a binary frame. Returns `null` for anything malformed — a wrong magic, a truncated buffer,
 * an oversized header, invalid JSON, or a header the schema rejects.
 *
 * Dropping rather than throwing matches how text frames behave (`decodeClientFrame` returns null):
 * this is a zero-trust boundary, and a throw here would take down whatever is pumping the socket.
 */
export function decodeBinaryFrame(bytes: Uint8Array): BinaryFrame | null {
  if (bytes.byteLength < BINARY_FRAME_PREFIX_BYTES) return null;
  for (let i = 0; i < BINARY_FRAME_MAGIC.length; i += 1) {
    if (bytes[i] !== BINARY_FRAME_MAGIC[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(4); // big-endian
  if (headerLen > MAX_HEADER_BYTES) return null;
  const headerEnd = BINARY_FRAME_PREFIX_BYTES + headerLen;
  if (headerEnd > bytes.byteLength) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes.subarray(BINARY_FRAME_PREFIX_BYTES, headerEnd)));
  } catch {
    return null;
  }
  const header = BinaryFrameHeader.safeParse(parsed);
  if (!header.success) return null;
  return { header: header.data, payload: bytes.subarray(headerEnd) };
}

/** True when a buffer starts with the CADRE binary-frame magic. Cheap pre-filter for a decoder. */
export function isBinaryFrame(bytes: Uint8Array): boolean {
  if (bytes.byteLength < BINARY_FRAME_MAGIC.length) return false;
  for (let i = 0; i < BINARY_FRAME_MAGIC.length; i += 1) {
    if (bytes[i] !== BINARY_FRAME_MAGIC[i]) return false;
  }
  return true;
}

/**
 * Coerce whatever a runtime hands us for a binary message into `Uint8Array`, without copying when
 * it can be avoided.
 *
 * The shapes that actually occur: `ws` on the server delivers `Buffer`, or `Buffer[]` when
 * `WebSocketServer` is configured not to concatenate fragments; a browser `WebSocket` delivers
 * `ArrayBuffer` when `binaryType === "arraybuffer"` and a `Blob` otherwise; `node-datachannel`
 * delivers `Buffer`. `Blob` is asynchronous and is handled separately by {@link toBytesAsync}.
 */
export function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data; // Buffer is a Uint8Array
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) {
    const parts: Uint8Array[] = [];
    for (const part of data) {
      const bytes = toBytes(part);
      if (!bytes) return null;
      parts.push(bytes);
    }
    const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
    return out;
  }
  return null;
}

interface BlobLike { arrayBuffer(): Promise<ArrayBuffer> }

function isBlobLike(data: unknown): data is BlobLike {
  return typeof (data as BlobLike | undefined)?.arrayBuffer === "function";
}

/** {@link toBytes}, plus the browser `Blob` case, which can only be read asynchronously. */
export async function toBytesAsync(data: unknown): Promise<Uint8Array | null> {
  const sync = toBytes(data);
  if (sync) return sync;
  if (isBlobLike(data)) return new Uint8Array(await data.arrayBuffer());
  return null;
}

/* ------------------------------------------------------------------ *
 * Text-transport fallback
 *
 * The relay socket and the WebRTC data channel carry a sealed `RelayFrame` whose `ciphertext` is a
 * `z.string()`, and the seal itself (`@cadre/crypto`'s `secretboxSeal`) takes a UTF-8 string. So on
 * those paths a binary frame travels as a `BinaryEnvelope` text frame with a base64 payload:
 * correct and byte-exact, but paying the base64 cost the direct path avoids.
 * ------------------------------------------------------------------ */

/** Wrap a binary frame as the text `binary.frame` message. */
export function toBinaryEnvelope(header: BinaryFrameHeaderMsg, payload: Uint8Array): BinaryEnvelopeMsg {
  return { type: "binary.frame", header, payloadB64: base64Encode(payload) };
}

/** Unwrap a `binary.frame` message back into header + bytes. `null` if the base64 is invalid. */
export function fromBinaryEnvelope(envelope: BinaryEnvelopeMsg): BinaryFrame | null {
  const payload = base64Decode(envelope.payloadB64);
  if (!payload) return null;
  return { header: envelope.header, payload };
}

const BUFFER_CTOR = (globalThis as { Buffer?: { from(input: Uint8Array | string, enc?: string): Uint8Array & { toString(enc: string): string } } }).Buffer;

export function base64Encode(bytes: Uint8Array): string {
  if (BUFFER_CTOR) return BUFFER_CTOR.from(bytes).toString("base64");
  let binary = "";
  // Chunked so a large payload does not blow the argument limit of String.fromCharCode.
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64Decode(value: string): Uint8Array | null {
  if (value.length === 0) return new Uint8Array(0);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  // Checked before either branch, so Node and the browser agree on what is valid. `atob` accepts
  // unpadded input and `Buffer.from` truncates silently at the first bad byte; leaving the length
  // check to the runtime made the same string decode in Node and fail in a webview.
  const expected = expectedBase64Bytes(value);
  if (expected < 0) return null;
  try {
    if (BUFFER_CTOR) {
      const buf = BUFFER_CTOR.from(value, "base64");
      return buf.byteLength === expected ? buf : null;
    }
    const binary = atob(value);
    if (binary.length !== expected) return null;
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Byte count for canonical base64, or -1 when the length itself is not canonical. Non-zero
 *  padding bits (`"AB=="`) are tolerated: the payload is opaque bytes, so the low bits of a final
 *  partial group change nothing a reader can observe. */
function expectedBase64Bytes(value: string): number {
  if (value.length % 4 !== 0) return -1;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}
