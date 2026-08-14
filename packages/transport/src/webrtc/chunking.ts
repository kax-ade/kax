import type { BinaryEnvelopeMsg, BinaryFrameHeaderMsg } from "@cadre/protocol";
import {
  BINARY_FRAME_PREFIX_BYTES, MAX_HEADER_BYTES,
  decodeBinaryFrame, encodeBinaryFrame, toBinaryEnvelope, type BinaryFrame,
} from "../binary-frame.js";

/**
 * # Chunking bulk payloads across a WebRTC data channel
 *
 * SCTP refuses an oversized message outright, so a bulk payload that fits every other transport
 * cannot cross the P2P path in one frame. The `seq`/`final` fields have been in
 * {@link BinaryFrameHeaderMsg} since the frame layout was designed for exactly this; what follows
 * is the sender and the reassembler that use them. See
 * `docs/superpowers/specs/2026-08-08-runtime-transport-distribution-decisions.md` §7.11.
 *
 * ## The limit, measured rather than assumed
 *
 * `node-datachannel@0.27.0` (libdatachannel) on this machine, over a real loopback channel:
 *
 * | message | result |
 * |---|---|
 * | `dc.maxMessageSize()` | **262144**, reported identically by both peers |
 * | 262143 and 262144 UTF-8 bytes | delivered |
 * | 262145 bytes | `sendMessage` throws `Message size exceeds limit`; nothing is delivered |
 * | 400000 bytes as 200000 two-byte characters | throws — the limit counts **UTF-8 bytes**, not JS characters |
 *
 * The channel survives a refused send (a 1 KiB message straight after one still arrives), which is
 * what makes the pre-existing "fall through to the socket floor" `catch` a correct backstop rather
 * than a wedge. `chunked-loopback.test.ts` re-measures the table against a real channel on every
 * run, so the number cannot rot into folklore.
 *
 * 256 KiB is also the browser half of the story: Chrome advertises `a=max-message-size:262144` and
 * refuses larger sends, so the negotiated minimum against a webview peer is the same number.
 *
 * ## Why the payload budget is 128 KiB
 *
 * A chunk does not travel as raw bytes. It is base64 inside a `binary.frame` envelope, that JSON is
 * sealed by `secretboxSeal`, and the ciphertext is base64 again inside a `RelayFrame` — two base64
 * layers, so P payload bytes cost about 16/9 ≈ 1.78 P on the wire:
 *
 * ```text
 *   131072 payload
 * → 174764 base64                       (4/3)
 * → 174964 envelope JSON                (+ header, field names)
 * → 174980 sealed plaintext + MAC       (+16)
 * → 233308 ciphertext base64            (4/3)
 * → ~233470 relay.frame JSON            (+ nonce, scope, machineId)
 * ```
 *
 * That leaves ~28 KiB of headroom under 262144, and the arithmetic is asserted in the tests. A
 * smaller chunk would multiply the per-chunk seal, which §3.2 measured as by far the most
 * expensive thing on this path.
 *
 * 128 KiB is a *default*, not a constant: `machineId`, `sessionId` and `requestId` are unbounded
 * strings in the schema, so {@link chunkBinaryFrame} recomputes the budget from the carrier header
 * it actually built and shrinks the chunk when the routing scope is unusually large. Sizing every
 * chunk at 128 KiB regardless would have turned one oversized send into several oversized sends.
 *
 * ## The socket floor obeys the same number (§7.13)
 *
 * Measured on the data channel, but **adopted as the ceiling for both paths**. The floor has one of
 * its own — socket.io's `maxHttpBufferSize`, now `MAX_RELAY_SOCKET_MESSAGE_BYTES` — and leaving the
 * two apart meant an `fs.readFile` frame crossed P2P and killed the socket it fell back to. So a
 * frame is measured *before* a path is chosen and split if it is over this number, whether it is
 * about to take the channel or the socket. One ceiling has two consequences worth stating:
 *
 * - A transfer that starts on the channel and finishes on the floor (or the reverse) is made of
 *   chunks every hop can carry, so a mid-transfer path change costs nothing.
 * - `MAX_RELAY_SOCKET_MESSAGE_BYTES` only has to cover the frames chunking cannot split — a text
 *   command or event — rather than the bulk ones, which is why it did not have to grow.
 *
 * ## Text frames are splittable too (§7.14)
 *
 * That last sentence was true of the *ceiling* and false of the frames: a text message over
 * `MAX_RELAY_FRAME_BYTES` was dropped, so a multi-MB `session.event` — an agent tool result, a
 * pasted file, a mirrored transcript line — never arrived. {@link chunkTextFrame} gives it a
 * {@link TRANSPORT_TEXT} wrapper and hands it to the same splitter, so there is still exactly one
 * carrier scheme and one set of memory caps. It is used **only where the alternative is a drop**,
 * which is what keeps the change invisible to a peer that predates it; see `chunkTextFrame`.
 */
export const MAX_DATACHANNEL_MESSAGE_BYTES = 262_144;

/** Payload bytes per chunk. Derived from the budget above; see the module comment. */
export const CHUNK_PAYLOAD_BYTES = 128 * 1024;

/**
 * The chunk carrier's `type`.
 *
 * A transport-owned type rather than a re-use of the payload's own, because `seq`/`final` are
 * *already spoken for one layer up*: `FsManager` streams a file as `fs.readFile.chunk` frames
 * numbered 0..n under one `requestId`, and `DaemonFsClient` reassembles them. A transport that
 * renumbered those fields would be writing over application state. So the whole original frame —
 * its header included — becomes the opaque payload of a `transport.chunk` frame whose own
 * `seq`/`final` are the transport's, used exactly as the header documents them.
 */
export const TRANSPORT_CHUNK = "transport.chunk";

/**
 * Highest chunk index accepted, matching the ceiling `FsManager` applies for the same reason: a
 * frame claiming a two-billion `seq` would otherwise be a one-message denial of service. At 128 KiB
 * a chunk this still allows an 8 GiB message, which {@link ChunkReassemblerLimits.maxMessageBytes}
 * refuses long before this does.
 */
export const MAX_CHUNK_SEQ = 65_535;

/**
 * The wrapper's `type` for a **text** frame that has been split (§7.14).
 *
 * A text command or event is not a binary frame, so it has no header to carry down into the
 * carriers. It is given one: its UTF-8 JSON becomes the payload of a `transport.text` frame, and
 * that frame is then split by {@link chunkBinaryFrame} exactly as a bulk one is. The carriers are
 * ordinary `transport.chunk`s — one scheme, one reassembler, one set of memory caps — and the
 * wrapper is what tells the far side that the bytes it just rebuilt are a message rather than a
 * payload.
 *
 * A separate type rather than a flag on the carrier because the carrier is the *transport's*
 * envelope and stays uniform: the reassembler joins bytes and never inspects what they mean.
 *
 * `BinaryFrameHeader.type` is documented as a free-form namespaced string whose unrecognised values
 * a receiver drops, so this is additive under §8. What an older peer does with it is stated on
 * {@link chunkTextFrame}.
 */
export const TRANSPORT_TEXT = "transport.text";

/**
 * What one *chunk* costs the reassembler's accounting on top of its payload.
 *
 * Without it the caps are not a memory bound at all: a peer sending 65536 empty chunks per group
 * holds a map entry and a `Uint8Array` object each while `pendingBytes` stays at zero. Charging a
 * floor per chunk turns the byte ceilings into chunk ceilings too — at the defaults, 32768 chunks
 * in one message and 65536 across all of them. 256 is a deliberate over-estimate of a `Map` entry
 * plus a typed-array header on V8.
 */
const CHUNK_OVERHEAD_BYTES = 256;

/** Ceiling on one reassembled message, when the receiver states no other. `FsManager` streams
 *  1 MiB frames, so this is eight of the largest thing the protocol asks for. */
export const DEFAULT_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

/**
 * The most JSON one {@link chunkTextFrame} group may carry.
 *
 * Derived from what the *receiver* will accept rather than chosen: a group is charged its payload
 * plus {@link CHUNK_OVERHEAD_BYTES} per chunk against {@link DEFAULT_MAX_MESSAGE_BYTES}, so a
 * sender that ignored the accounting would spend several MB building a group the far side refuses
 * on its last chunk. This is the cheap early-out; `chunkTextFrame` also checks the exact charge
 * against the group it actually built, because an unusually large routing scope shrinks the chunk
 * and multiplies the per-chunk overhead.
 *
 * The subtracted terms are the widest each can be: 64 chunks of overhead at the default width, the
 * frame prefix, and a full {@link MAX_HEADER_BYTES} wrapper header (a real one is ~120 bytes).
 */
export const MAX_CHUNKED_TEXT_BYTES = DEFAULT_MAX_MESSAGE_BYTES
  - Math.ceil(DEFAULT_MAX_MESSAGE_BYTES / CHUNK_PAYLOAD_BYTES) * CHUNK_OVERHEAD_BYTES
  - BINARY_FRAME_PREFIX_BYTES
  - MAX_HEADER_BYTES;

/**
 * UTF-8 byte length without allocating an encoded copy.
 *
 * The two comparisons that bracket it are exact: UTF-8 never uses fewer than 1 byte per JS
 * character, and never more than 3 (a surrogate *pair* is 2 characters and 4 bytes, i.e. 2 per
 * character), so a string outside those bounds is decided without a scan. Our frames are base64
 * and JSON punctuation, so in practice the scan runs over pure ASCII.
 */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) { bytes += 1; continue; }
    if (code < 0x800) { bytes += 2; continue; }
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(i + 1);
      // Only a *matched* pair is one 4-byte code point. An unpaired high surrogate encodes as
      // U+FFFD, 3 bytes, and must not swallow whatever character follows it.
      if (i + 1 < value.length && low >= 0xdc00 && low <= 0xdfff) { bytes += 4; i += 1; continue; }
    }
    bytes += 3;
  }
  return bytes;
}

/** Whether a wire string is too large for one message on the path with this `limit`. */
export function exceedsMessageLimit(value: string, limit = MAX_DATACHANNEL_MESSAGE_BYTES): boolean {
  if (value.length > limit) return true;      // >= 1 byte per character
  if (value.length * 3 <= limit) return false; // <= 3 bytes per character
  return utf8ByteLength(value) > limit;
}

/**
 * The most a JSON string can cost per source character: `JSON.stringify` renders a control
 * character, or a lone surrogate, as a six-byte \uXXXX escape. Every unescaped alternative is
 * cheaper - at most 3 UTF-8 bytes for a BMP character, and 4 for a surrogate *pair*, which is two
 * characters.
 */
const MAX_JSON_BYTES_PER_CHAR = 6;

/**
 * The `relay.frame` skeleton with every field present and all values empty:
 * `{"type":"relay.frame","scope":"session","machineId":"","sessionId":"","senderUserId":"",`
 * `"targetUserId":"","nonce":"","ciphertext":""}`. Asserted against the real thing in the tests, so
 * it cannot drift as fields are added.
 */
const RELAY_FRAME_SKELETON_BYTES = 160;

/** The routing strings a `RelayFrame` carries in clear, for {@link frameMayExceed}. */
export interface SealedFrameShape {
  ciphertext: string;
  nonce: string;
  machineId: string;
  sessionId?: string;
  targetUserId?: string;
}

/**
 * Could the serialized `relay.frame` for this sealed payload exceed `limit`?
 *
 * **A genuine upper bound, not an estimate**, and that is the whole requirement: `false` has to
 * mean "certainly under", because a sender that trusts a `false` skips the measurement and emits.
 * `ciphertext` and `nonce` are this process's own base64 from `secretboxSeal`, so they are one
 * ASCII byte per character and need no escaping; the routing ids are unbounded strings from the
 * schema, so they are charged at the worst {@link MAX_JSON_BYTES_PER_CHAR} a JSON encoder can
 * spend. A frame that answers `false` here cannot be over `limit` however hostile its metadata.
 *
 * **What it buys.** Since §7.13 a frame is measured before a path is chosen, so the ordinary case —
 * an ordinary-sized event with no data channel open — would otherwise pay a `JSON.stringify` of the
 * whole frame purely to learn that it is small, and then pay it again inside socket.io. At PTY
 * output rates that is the serialization bill twice per frame. Answering `true` too readily costs
 * only that one `JSON.stringify`, which then finds nothing; the bound is therefore deliberately
 * loose in the safe direction and exact in the unsafe one.
 */
export function frameMayExceed(frame: SealedFrameShape, limit = MAX_DATACHANNEL_MESSAGE_BYTES): boolean {
  const routing = frame.machineId.length + (frame.sessionId?.length ?? 0) + (frame.targetUserId?.length ?? 0);
  const bound = frame.ciphertext.length + frame.nonce.length
    + routing * MAX_JSON_BYTES_PER_CHAR + RELAY_FRAME_SKELETON_BYTES;
  return bound > limit;
}

/** True for a frame this module produced. Senders use it to refuse to chunk a chunk. */
export function isTransportChunk(header: BinaryFrameHeaderMsg): boolean {
  return header.type === TRANSPORT_CHUNK;
}

/** True for the wrapper {@link chunkTextFrame} builds: the rebuilt bytes are a text message. */
export function isTransportText(header: BinaryFrameHeaderMsg): boolean {
  return header.type === TRANSPORT_TEXT;
}

/* ------------------------------------------------------------------ *
 * Sender
 * ------------------------------------------------------------------ */

/** Per-process group-id prefix, so two senders on one channel cannot collide by counting. */
const senderPrefix = Math.floor(Math.random() * 0xffffffff).toString(36);
let groupCounter = 0;

function nextGroupId(): string {
  groupCounter += 1;
  return `chk-${senderPrefix}-${groupCounter.toString(36)}`;
}

export interface ChunkOptions {
  chunkBytes?: number;
  /** Test hook. Production callers let the module number its own groups. */
  groupId?: string;
}

/**
 * Wire cost of the two base64 layers over a chunk *payload*: base64 into `payloadB64`, then base64
 * again over the seal's ciphertext.
 */
const PAYLOAD_INFLATION = 16 / 9;

/**
 * Wire cost of the chunk *header*. It is JSON inside the sealed plaintext, so it pays the outer
 * base64 only — one 4/3, not two.
 */
const HEADER_INFLATION = 4 / 3;

/**
 * Everything neither payload nor header: the `relay.frame` field names, `machineId`, the base64
 * nonce, the seal's 16-byte MAC, `targetUserId` on a daemon reply, JSON punctuation. Measured at
 * ~160 bytes for a realistic frame; 1 KiB is a deliberate over-provision, and costs 576 payload
 * bytes per chunk to hold.
 */
const WIRE_CONSTANT_BYTES = 1024;

/**
 * The largest payload that still fits one message, given a carrier header of `headerBytes` of
 * which `routingBytes` are `machineId`/`sessionId`.
 *
 * The routing fields are charged twice over: once sealed inside the carrier header, and once
 * **in clear on the outer `RelayFrame`**, which is how the relay picks a room and how each end
 * picks a key. Charging them at 4/3 only — as if they appeared once — is what let a legal 60 KB
 * `machineId` produce chunks that were each still too large for the channel.
 *
 * All three are unbounded strings in the schema, so 128 KiB is only *known* safe for the headers
 * real deployments use. Deriving the budget per call shrinks the chunk instead of turning one
 * oversized send into several.
 */
function payloadBudget(headerBytes: number, routingBytes: number): number {
  const overhead = headerBytes * HEADER_INFLATION + routingBytes;
  return Math.floor((MAX_DATACHANNEL_MESSAGE_BYTES - WIRE_CONSTANT_BYTES - overhead) / PAYLOAD_INFLATION);
}

/**
 * Split one binary frame into `transport.chunk` envelopes small enough to cross the channel.
 *
 * The *encoded* frame is what gets split — magic, header and payload as one byte string — so the
 * original arrives at the far side byte-identical, header included, and nothing above the
 * transport ever learns that it was divided. `requestId` names the group, `seq` numbers the pieces
 * from 0, and the last carries `final`.
 *
 * `machineId`/`sessionId` are copied onto every chunk because they are the *routing* scope: the
 * relay picks a room from `sessionId` and both ends pick the sealing key from it. Copying them is
 * not a leak — the outer `RelayFrame` carries the same `sessionId` in clear today.
 *
 * The chunk may come out **smaller than asked for**: {@link payloadBudget} is recomputed from the
 * carrier header actually built, so an unusually large routing scope shrinks the pieces rather than
 * producing pieces that are each still too big.
 *
 * Returns `null` when the frame cannot be split usefully: a `transport.chunk` is never nested (that
 * would let one hostile frame expand without bound on the way in), a non-positive chunk size is a
 * caller bug rather than something to loop forever over, a header over the 64 KiB encode cap has
 * nothing to split, and a routing scope that leaves no room for any payload at all has no chunking
 * that would help. In every case the caller falls back to its socket floor, as it does today.
 */
export function chunkBinaryFrame(
  header: BinaryFrameHeaderMsg,
  payload: Uint8Array,
  options: ChunkOptions = {},
): BinaryEnvelopeMsg[] | null {
  if (isTransportChunk(header)) return null;
  const requested = options.chunkBytes ?? CHUNK_PAYLOAD_BYTES;
  if (!Number.isInteger(requested) || requested <= 0) return null;

  let encoded: Uint8Array;
  try {
    encoded = encodeBinaryFrame(header, payload);
  } catch {
    return null; // an over-cap header: nothing to split usefully, leave it to the caller's floor
  }

  const groupId = options.groupId ?? nextGroupId();
  const carrier = {
    type: TRANSPORT_CHUNK,
    requestId: groupId,
    ...(header.machineId === undefined ? {} : { machineId: header.machineId }),
    ...(header.sessionId === undefined ? {} : { sessionId: header.sessionId }),
  };
  // `seq`/`final` are added per chunk; MAX_CHUNK_SEQ and `false` are their widest renderings.
  const carrierBytes = utf8ByteLength(JSON.stringify({ ...carrier, seq: MAX_CHUNK_SEQ, final: false }));
  const routingBytes = utf8ByteLength((header.machineId ?? "") + (header.sessionId ?? ""));
  const budget = payloadBudget(carrierBytes, routingBytes);
  if (budget <= 0) return null; // the routing scope alone will not fit: the floor is the only path
  const chunkBytes = Math.min(requested, budget);

  const count = Math.max(1, Math.ceil(encoded.byteLength / chunkBytes));
  if (count > MAX_CHUNK_SEQ + 1) return null; // the receiver would refuse the tail anyway

  const out: BinaryEnvelopeMsg[] = [];
  for (let seq = 0; seq < count; seq += 1) {
    const start = seq * chunkBytes;
    out.push(toBinaryEnvelope(
      { ...carrier, seq, final: seq === count - 1 },
      encoded.subarray(start, Math.min(start + chunkBytes, encoded.byteLength)),
    ));
  }
  return out;
}

/** Per-process prefix for the wrapper's `requestId`, minted like a group id and for the same reason. */
let textCounter = 0;

function nextTextId(): string {
  textCounter += 1;
  return `txt-${senderPrefix}-${textCounter.toString(36)}`;
}

const textEncoder = new TextEncoder();
/** `fatal`, so a group that rebuilds into invalid UTF-8 is refused rather than silently repaired
 *  into a string that then fails to parse for a reason nobody can trace back to the bytes. */
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Split an oversized **text** frame — a `session.event`, a command — into the same carriers (§7.14).
 *
 * `json` is the serialized message, *not* the sealed `RelayFrame` around it: each carrier is sealed
 * on its own way out, so what travels is the message's own bytes. They become the payload of a
 * {@link TRANSPORT_TEXT} wrapper frame, and that frame is split by {@link chunkBinaryFrame}, so
 * everything §7.11 established — the 128 KiB budget derived from the routing scope, the never-nested
 * rule, the receiver's caps and its per-chunk charge — applies unchanged. The far side rebuilds the
 * wrapper, reads its payload back with {@link textFromFrame} and dispatches the message.
 *
 * `routing` is the scope the carriers must carry: the relay picks a room from `sessionId` and both
 * ends pick the sealing key from it, so a session-scoped message must name its session on every
 * chunk or the pieces would be sealed with the wrong key and routed to the wrong room.
 *
 * **What this costs while it runs.** Splitting an N-byte message allocates about 3N on top of what
 * the caller already holds — the encoded payload, the wrapper, and the base64 carriers — against
 * the ~2.3N the caller has spent sealing and serializing the whole frame to discover it was
 * oversized. Transient, freed as soon as the chunks are emitted, and bounded by
 * {@link MAX_CHUNKED_TEXT_BYTES}: at the cap, tens of MB briefly, on a path that only runs for a
 * message over a megabyte. It is not free, and the alternative on this path is losing the message.
 *
 * **Callers use it only where the frame would otherwise be dropped** — over
 * `MAX_RELAY_FRAME_BYTES`, never merely over the data channel's 256 KiB. A text frame between those
 * two numbers crosses the socket floor whole today, and chunking it would stop it reaching a peer
 * that predates this, which is a regression bought for a hop's worth of latency. Nothing that
 * arrives today stops arriving; what changes is only what used to be refused.
 *
 * **What an older peer does with it, precisely.** A peer with §7.11's reassembler and not this one
 * accepts the carriers, assembles them under its own caps, and hands the rebuilt frame to its
 * binary dispatch — where `transport.text` is an unrecognised `type` and is dropped, which is what
 * `FsManager.handleBinary` already does for one ("unknown bulk type: dropped, as text is"). So the
 * message still does not arrive, exactly as it did not before, but the drop now happens at that
 * peer's application boundary rather than at our sender: it spends a bounded reassembly — capped
 * by the same 8 MiB / 16 MiB / 16-group limits, and aged out on the same TTL if a chunk is lost —
 * that it did not spend before. A peer older than §7.11 drops the carriers themselves and spends
 * nothing. Neither hangs, neither is disconnected, and neither loses anything it used to receive.
 *
 * `null` when the message cannot be moved this way, and the caller then does what it did before:
 * over {@link MAX_CHUNKED_TEXT_BYTES}, a routing scope that leaves no room for a payload, or a
 * group whose exact charge still exceeds what a default receiver accepts. The last of those is
 * decided **after** the group is built, because the chunk width is `chunkBinaryFrame`'s to choose
 * and re-deriving it here would be a second copy of the budget to disagree with the first. It
 * costs a discarded build, and only for a routing scope over ~60 KB — the point at which the
 * shrunken chunks multiply the per-chunk charge past the slack {@link MAX_CHUNKED_TEXT_BYTES}
 * already leaves.
 */
export function chunkTextFrame(
  json: string,
  routing: { machineId?: string; sessionId?: string },
  options: ChunkOptions = {},
): BinaryEnvelopeMsg[] | null {
  // Measured before the encode, not after: the string is already the largest thing in memory on
  // this path, and a message that is going to be refused should not be copied first.
  if (utf8ByteLength(json) > MAX_CHUNKED_TEXT_BYTES) return null;
  const payload = textEncoder.encode(json);
  const header: BinaryFrameHeaderMsg = {
    type: TRANSPORT_TEXT,
    requestId: nextTextId(),
    ...(routing.machineId === undefined ? {} : { machineId: routing.machineId }),
    ...(routing.sessionId === undefined ? {} : { sessionId: routing.sessionId }),
  };
  const chunks = chunkBinaryFrame(header, payload, options);
  if (chunks === null) return null;
  // The charge a default receiver will apply, computed exactly rather than assumed: the encoded
  // wrapper's bytes plus the per-chunk floor. A group over this is refused on arrival, so sending
  // it would be several MB spent to lose them.
  const encoded = BINARY_FRAME_PREFIX_BYTES + utf8ByteLength(JSON.stringify(header)) + payload.byteLength;
  if (encoded + chunks.length * CHUNK_OVERHEAD_BYTES > DEFAULT_MAX_MESSAGE_BYTES) return null;
  return chunks;
}

/**
 * The text a {@link TRANSPORT_TEXT} frame carries, or `null` if it is not one or its payload is not
 * valid UTF-8.
 *
 * The caller still has to parse and validate what comes back — this is a decoder, not a boundary.
 *
 * Note what a completed text group costs at this instant: the joined frame, the string decoded
 * here, and whatever the caller's `JSON.parse` builds from it are live at once, so a message at the
 * reassembler's per-message cap peaks at several times that cap. The caps bound what is *held while
 * assembling*, which is the part a peer controls by trickling chunks; the completion spike lasts as
 * long as the dispatch, and is the one an 8 MiB bulk frame already caused.
 */
export function textFromFrame(frame: BinaryFrame): string | null {
  if (!isTransportText(frame.header)) return null;
  try {
    return textDecoder.decode(frame.payload);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Reassembler
 * ------------------------------------------------------------------ */

export interface ChunkReassemblerLimits {
  /** Ceiling on one reassembled message. Defaults to {@link DEFAULT_MAX_MESSAGE_BYTES}. */
  maxMessageBytes?: number;
  /** Ceiling on everything assembling at once. Default 16 MiB. This is the memory bound. */
  maxTotalBytes?: number;
  /** How many groups may assemble concurrently. Default 16. Bytes alone are not a bound when a
   *  peer can open thousands of groups each one chunk short of completion. */
  maxGroups?: number;
  /** How long a group may sit without a new chunk. Default 60 s. */
  ttlMs?: number;
  /** Injectable clock, for tests. */
  now?: () => number;
  /**
   * Diagnostics for a discard. Silent by default, and **rate-limited** to
   * {@link DROP_REPORT_BUDGET} calls for the life of the instance: a peer that can provoke a drop
   * per frame must not be able to write the log at line rate. A throw from it is swallowed.
   */
  onDrop?: (reason: string) => void;
}

/** How many drops one reassembler will report before it goes quiet. */
export const DROP_REPORT_BUDGET = 32;

/** A positive integer limit, defaulted and floored: a `NaN` or fractional cap is not a cap. */
function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

interface PendingGroup {
  chunks: Map<number, Uint8Array>;
  /** Payload bytes, for the completeness join. */
  bytes: number;
  /** Payload bytes plus {@link CHUNK_OVERHEAD_BYTES} per chunk, for the caps. */
  charged: number;
  maxSeq: number;
  finalSeq?: number;
  /** Width of the interior chunks, learned from the first non-final arrival. */
  chunkSize?: number;
  /** Width of the final chunk, which is never wider than an interior one. */
  finalSize?: number;
  touched: number;
}

/**
 * Rebuilds frames split by {@link chunkBinaryFrame}, and passes everything else straight through.
 *
 * One instance per inbound channel — per remote peer on the daemon, one per transport on the
 * client — because a group id is only unique within the sender that minted it.
 *
 * ## What it is defended against
 *
 * - **Out-of-order arrival.** Chunks are stored by index in a map, never appended, so order of
 *   arrival is irrelevant. A group completes when its `final` index has been seen *and* every
 *   index below it is present, which is checked in O(1) from `maxSeq` and the map's size rather
 *   than by walking to `finalSeq`.
 * - **Interleaving.** Groups are keyed by the sender-minted `requestId`, so any number of
 *   transfers may be in flight over one channel without touching one another.
 * - **A peer that vanishes mid-message.** Nothing is waiting on the missing tail: the group is a
 *   map entry that ages out on {@link ChunkReassemblerLimits.ttlMs} (swept on the next accept, so
 *   there is no timer to leak) and is dropped outright by {@link reset} when the channel closes.
 * - **Unbounded growth.** Three independent caps: per-message bytes, total pending bytes, and
 *   group count. A new chunk that would breach the total evicts the least recently touched groups
 *   first, and is itself refused if it still does not fit. Every chunk is charged
 *   {@link CHUNK_OVERHEAD_BYTES} on top of its payload, so a flood of *empty* chunks — which would
 *   otherwise cost map entries the byte cap never sees — is bounded by the same numbers.
 * - **A sender contradicting itself.** A repeated index, two different `final` indices, a chunk
 *   past `final`, or a size that disagrees with the group's other chunks discards the whole group
 *   rather than reassembling a plausible-looking splice of them.
 *
 * ## What it is *not*
 *
 * **Not an integrity mechanism.** A group carries no length, count or digest of the frame it
 * rebuilds, so a peer that lies — one chunk labelled `final`, or two frames spliced under one
 * group id — produces a short frame. That is not a capability chunking adds: the same peer can
 * send the same short frame unchunked, over either path. Content integrity belongs to the protocol
 * that asked for the bytes, where it already lives — `fs.writeFile` states `bytes` on the command
 * and `fs.readFile.result` states the chunk count, and each refuses a transfer that disagrees.
 */
export class BinaryChunkReassembler {
  private readonly groups = new Map<string, PendingGroup>();
  private readonly maxMessageBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxGroups: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly report: (reason: string) => void;
  private total = 0;
  private dropsReported = 0;

  constructor(limits: ChunkReassemblerLimits = {}) {
    this.maxMessageBytes = positiveLimit(limits.maxMessageBytes, DEFAULT_MAX_MESSAGE_BYTES);
    this.maxTotalBytes = positiveLimit(limits.maxTotalBytes, 16 * 1024 * 1024);
    this.maxGroups = positiveLimit(limits.maxGroups, 16);
    this.ttlMs = positiveLimit(limits.ttlMs, 60_000);
    this.now = limits.now ?? (() => Date.now());
    this.report = limits.onDrop ?? (() => { /* silent by default */ });
  }

  /** Groups still assembling. */
  get pendingGroups(): number { return this.groups.size; }
  /** Accounted bytes held: payload plus {@link CHUNK_OVERHEAD_BYTES} per chunk. Never exceeds
   *  `maxTotalBytes`, which is what makes that number a memory bound rather than a payload bound. */
  get pendingBytes(): number { return this.total; }

  /**
   * Report a discard, at most {@link DROP_REPORT_BUDGET} times.
   *
   * Both halves matter. Unbudgeted, a peer that can provoke a drop per frame writes the log at
   * line rate; unguarded, a `log` that throws would take down the socket pump that called
   * `accept`, turning a dropped chunk into a dropped connection.
   */
  private onDrop(reason: string): void {
    if (this.dropsReported >= DROP_REPORT_BUDGET) return;
    this.dropsReported += 1;
    const suffix = this.dropsReported === DROP_REPORT_BUDGET ? " (further drops will not be reported)" : "";
    try { this.report(`${reason}${suffix}`); } catch { /* a subscriber's problem, not the channel's */ }
  }

  /**
   * Feed every inbound binary frame through this.
   *
   * Returns the frame to dispatch — the frame itself when it was never chunked, the rebuilt
   * original when a group just completed — or `null` while a group is still incomplete or when the
   * frame was discarded.
   */
  accept(frame: BinaryFrame): BinaryFrame | null {
    // Before the early return, not after: a channel busy with ordinary frames and no further
    // chunks would otherwise hold an abandoned group for as long as it stayed busy. `sweep` is a
    // no-op when nothing is assembling, which is the overwhelmingly common case.
    this.sweep();
    if (!isTransportChunk(frame.header)) return frame;

    const { requestId, seq, final } = frame.header;
    if (seq === undefined || !Number.isInteger(seq) || seq < 0 || seq > MAX_CHUNK_SEQ) {
      this.onDrop(`chunk for ${requestId} has an unusable seq ${String(seq)}`);
      return null;
    }
    const size = frame.payload.byteLength;
    const charge = size + CHUNK_OVERHEAD_BYTES;
    if (charge > this.maxMessageBytes) {
      this.onDrop(`chunk ${seq} of ${requestId} is ${size} bytes, over the ${this.maxMessageBytes} message cap`);
      this.discard(requestId);
      return null;
    }

    // Every rejection below is decided *before* `makeRoom` runs, so a chunk that is going to be
    // refused can never evict a healthy transfer on its way to being refused.
    let group = this.groups.get(requestId);
    if (group) {
      const failure = this.rejectionFor(group, requestId, seq, size, final === true);
      if (failure !== undefined) {
        this.onDrop(failure);
        this.discard(requestId);
        return null;
      }
      if (!this.makeRoom(charge, requestId)) {
        this.onDrop(`no room for chunk ${seq} of ${requestId}`);
        this.discard(requestId);
        return null;
      }
    } else {
      if (!this.makeRoom(charge, undefined)) {
        this.onDrop(`no room for a new group ${requestId} of ${size} bytes`);
        return null;
      }
      group = { chunks: new Map(), bytes: 0, charged: 0, maxSeq: -1, touched: this.now() };
      this.groups.set(requestId, group);
    }

    // Copied, not retained: `frame.payload` is a subarray of the decoder's buffer, and holding it
    // would pin the whole inbound message for as long as the group is open.
    group.chunks.set(seq, Uint8Array.from(frame.payload));
    group.bytes += size;
    group.charged += charge;
    group.maxSeq = Math.max(group.maxSeq, seq);
    group.touched = this.now();
    this.total += charge;
    if (final === true) { group.finalSeq = seq; group.finalSize = size; }
    else if (group.chunkSize === undefined) group.chunkSize = size;

    // O(1): indices are unique map keys and none exceeds `maxSeq`, so "every index up to finalSeq
    // is present" is exactly "maxSeq is finalSeq and there are finalSeq + 1 of them".
    if (group.finalSeq === undefined) return null;
    if (group.maxSeq !== group.finalSeq || group.chunks.size !== group.finalSeq + 1) return null;

    this.discard(requestId);
    const joined = new Uint8Array(group.bytes);
    let offset = 0;
    for (let i = 0; i <= group.finalSeq; i += 1) {
      const part = group.chunks.get(i)!;
      joined.set(part, offset);
      offset += part.byteLength;
    }
    const rebuilt = decodeBinaryFrame(joined);
    if (!rebuilt) {
      this.onDrop(`${requestId} reassembled into something that is not a binary frame`);
      return null;
    }
    if (isTransportChunk(rebuilt.header)) {
      // A chunk carrying a chunk is either a bug or an attempt to make one message unfold into
      // many. The sender never nests, so refuse rather than recurse.
      this.onDrop(`${requestId} reassembled into a nested chunk`);
      return null;
    }
    return rebuilt;
  }

  /** Forget everything in flight. Called when the channel that fed it is gone. */
  reset(): void {
    this.groups.clear();
    this.total = 0;
  }

  /** Drop groups that have gone quiet. Lazy — driven by traffic, so there is no timer to leak. */
  private sweep(): void {
    if (this.groups.size === 0) return;
    const deadline = this.now() - this.ttlMs;
    for (const [id, group] of this.groups) {
      if (group.touched <= deadline) {
        this.onDrop(`${id} expired with ${group.chunks.size} chunks assembled`);
        this.discard(id);
      }
    }
  }

  /** Evict least-recently-touched groups until `size` more bytes fit. False if it never will. */
  private makeRoom(size: number, keep: string | undefined): boolean {
    if (size > this.maxTotalBytes) return false;
    while (this.total + size > this.maxTotalBytes) {
      const victim = this.oldestExcept(keep);
      if (victim === undefined) return false;
      this.onDrop(`evicted ${victim} to make room for ${size} bytes`);
      this.discard(victim);
    }
    if (keep === undefined) {
      while (this.groups.size >= this.maxGroups) {
        const victim = this.oldestExcept(undefined);
        if (victim === undefined) return false;
        this.onDrop(`evicted ${victim}: more than ${this.maxGroups} groups assembling`);
        this.discard(victim);
      }
    }
    return true;
  }

  private oldestExcept(keep: string | undefined): string | undefined {
    let oldest: string | undefined;
    let oldestAt = Infinity;
    for (const [id, group] of this.groups) {
      if (id === keep) continue;
      if (group.touched < oldestAt) { oldest = id; oldestAt = group.touched; }
    }
    return oldest;
  }

  private discard(requestId: string): void {
    const group = this.groups.get(requestId);
    if (!group) return;
    this.total -= group.charged;
    this.groups.delete(requestId);
  }

  /**
   * Why this chunk cannot join this group, or `undefined` if it can.
   *
   * Pure — it inspects and returns a reason rather than discarding — so that every contradiction
   * is known *before* {@link makeRoom} is allowed to evict anything on its behalf.
   */
  private rejectionFor(
    group: PendingGroup, requestId: string, seq: number, size: number, final: boolean,
  ): string | undefined {
    if (group.chunks.has(seq)) return `chunk ${seq} of ${requestId} arrived twice`;
    if (group.charged + size + CHUNK_OVERHEAD_BYTES > this.maxMessageBytes) {
      return `${requestId} exceeds the ${this.maxMessageBytes}-byte message cap`;
    }
    if (final && group.finalSeq !== undefined && group.finalSeq !== seq) {
      return `chunk ${seq} of ${requestId} contradicts final chunk ${group.finalSeq}`;
    }
    if (!final && group.finalSeq !== undefined && seq > group.finalSeq) {
      return `chunk ${seq} of ${requestId} is past its final chunk ${group.finalSeq}`;
    }
    if (final && group.maxSeq > seq) {
      // Declaring a last chunk below one already delivered would leave the group permanently
      // incomplete — dead memory until the TTL. Refuse it as the contradiction it is.
      return `final chunk ${seq} of ${requestId} is below chunk ${group.maxSeq}, already seen`;
    }
    // Uniform sizing. The sender slices at one fixed width, so every chunk but the last is exactly
    // that width and the last is no wider. A consistency check, not integrity (see the class
    // comment): it costs nothing and it refuses the sloppiest way of splicing two messages under
    // one group id.
    if (group.chunkSize !== undefined) {
      if (!final && size !== group.chunkSize) {
        return `chunk ${seq} of ${requestId} is ${size} bytes among ${group.chunkSize}-byte chunks`;
      }
      if (final && size > group.chunkSize) {
        return `final chunk ${seq} of ${requestId} is ${size} bytes, wider than its ${group.chunkSize}-byte chunks`;
      }
    }
    if (group.finalSize !== undefined && !final && size < group.finalSize) {
      return `chunk ${seq} of ${requestId} is narrower than the ${group.finalSize}-byte final chunk`;
    }
    return undefined;
  }
}
