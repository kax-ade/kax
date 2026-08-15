/**
 * Emits `ts-webrtc-vectors.json` by running the **real** TypeScript chunker.
 *
 * Not a re-implementation. This imports `@cadre/transport`'s built `dist/index.js` and calls its
 * real `chunkBinaryFrame`, `BinaryChunkReassembler`, `utf8ByteLength`, `exceedsMessageLimit` and
 * `frameMayExceed` — the same functions the daemon and the desktop client run, and the same ones a
 * browser peer will be running on the far end of a data channel. A hand-written fixture would only
 * prove the Rust agrees with whatever the author believed the TypeScript did, which is precisely
 * the belief a wire-format fence exists to distrust.
 *
 * Run it from a checkout that has `node_modules` and a built `packages/transport/dist`:
 *
 *   node crates/cadre-webrtc/tests/vectors/emit-ts-vectors.mjs \
 *        <repo-with-node_modules> > crates/cadre-webrtc/tests/vectors/ts-webrtc-vectors.json
 *
 * The argument exists because a git worktree has neither; it is the same convention
 * `crates/cadre-transport/tests/vectors/emit-ts-vectors.mjs` established.
 *
 * ## Why digests and not raw bytes for the big cases
 *
 * A 1 MiB payload becomes ~1.4 MB of base64 inside the envelope JSON, times several chunks, times
 * several cases: tens of megabytes of fixture. So each envelope is recorded as **the SHA-256 of its
 * exact JSON string** plus its exact `header` JSON string and payload byte length. Digest equality
 * over the whole JSON string is exactly as strong a fence as byte equality — it just is not
 * readable — and the header, which is the part a human ever wants to read, is recorded literally.
 * The small cases additionally carry the literal envelope JSON so the format is inspectable.
 *
 * ## Payloads are generated, not stored
 *
 * `ramp(length, offset)` is `(i + offset) % 251` — the same helper `chunking.test.ts` uses. 251 is
 * prime and below 256, so the sequence never aligns with a chunk boundary or a base64 group, which
 * is what makes a mis-sliced chunk visible. Both sides compute it; a `payloadHex` field would be
 * the same bytes at 2x the size.
 */
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createHash } from "node:crypto";

const repo = process.argv[2] ?? path.resolve(import.meta.dirname, "../../../..");
const dist = pathToFileURL(path.join(repo, "packages/transport/dist/index.js")).href;
const {
  BinaryChunkReassembler, CHUNK_PAYLOAD_BYTES, MAX_CHUNK_SEQ, MAX_DATACHANNEL_MESSAGE_BYTES,
  TRANSPORT_CHUNK, chunkBinaryFrame, exceedsMessageLimit, frameMayExceed, isTransportChunk,
  utf8ByteLength, encodeBinaryFrame, fromBinaryEnvelope,
} = await import(dist);

const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const shaBytes = (u8) => createHash("sha256").update(Buffer.from(u8)).digest("hex");
const hex = (u8) => Buffer.from(u8).toString("hex");
const ramp = (length, offset = 0) => Uint8Array.from({ length }, (_, i) => (i + offset) % 251);

/* ------------------------------------------------------------------ *
 * utf8ByteLength — the byte counter every size decision rests on
 * ------------------------------------------------------------------ */

// Emitted as code-point arrays rather than JSON strings: a lone surrogate is not
// representable in a JSON string that a strict UTF-8 reader will accept, and lone surrogates are
// the whole point of three of these cases. Rust rebuilds each from the units.
const utf16Cases = [
  { name: "empty", units: [] },
  { name: "ascii", units: [...("abc")].map((c) => c.charCodeAt(0)) },
  { name: "two_byte", units: [...("ä".repeat(10))].map((c) => c.charCodeAt(0)) },
  { name: "three_byte", units: [...("€€")].map((c) => c.charCodeAt(0)) },
  { name: "astral", units: [0xd83d, 0xde00] },
  { name: "astral_between_ascii", units: [0x61, 0xd83d, 0xde00, 0x62] },
  { name: "lone_high", units: [0xd800] },
  // The one that matters: an unpaired high surrogate must not swallow the character after it.
  { name: "lone_high_then_three_byte", units: [0xd800, 0x20ac] },
  { name: "lone_high_then_ascii", units: [0xd800, 0x61] },
  { name: "lone_low", units: [0xdc00] },
  { name: "low_then_high", units: [0xdc00, 0xd800] },
  { name: "lone_high_then_pair", units: [0xd800, 0xd800, 0xdc00] },
];
const utf8 = utf16Cases.map((c) => {
  const value = String.fromCharCode(...c.units);
  const measured = utf8ByteLength(value);
  const truth = new TextEncoder().encode(value).byteLength;
  if (measured !== truth) throw new Error(`${c.name}: utf8ByteLength ${measured} != TextEncoder ${truth}`);
  return { ...c, bytes: measured };
});

/* ------------------------------------------------------------------ *
 * exceedsMessageLimit — described, not stored: these strings are 256 KiB+
 * ------------------------------------------------------------------ */

const exceedsCases = [
  { name: "at_limit_ascii", ch: "x", repeat: MAX_DATACHANNEL_MESSAGE_BYTES },
  { name: "one_over_ascii", ch: "x", repeat: MAX_DATACHANNEL_MESSAGE_BYTES + 1 },
  { name: "empty", ch: "x", repeat: 0 },
  // Three bytes per character: inside the limit on the character count, outside on the byte count.
  // Neither fast path can decide it, so it is the case that fences the slow scan.
  { name: "three_byte_over", ch: "€", repeat: Math.floor(MAX_DATACHANNEL_MESSAGE_BYTES / 3) + 1 },
  { name: "three_byte_under", ch: "€", repeat: Math.floor(MAX_DATACHANNEL_MESSAGE_BYTES / 3) },
  { name: "two_byte_over", ch: "ä", repeat: MAX_DATACHANNEL_MESSAGE_BYTES / 2 + 1 },
  { name: "custom_limit_ascii", ch: "x", repeat: 100, limit: 99 },
  { name: "custom_limit_ascii_fits", ch: "x", repeat: 99, limit: 99 },
].map((c) => {
  const value = c.ch.repeat(c.repeat);
  return {
    ...c,
    charLength: value.length,
    byteLength: utf8ByteLength(value),
    expected: c.limit === undefined ? exceedsMessageLimit(value) : exceedsMessageLimit(value, c.limit),
  };
});

/* ------------------------------------------------------------------ *
 * frameMayExceed — an upper bound a sender trusts a `false` from
 * ------------------------------------------------------------------ */

const build = (spec) => ({
  ciphertext: (spec.ciphertextCh ?? "c").repeat(spec.ciphertextLen ?? 1024),
  nonce: "n".repeat(spec.nonceLen ?? 32),
  machineId: (spec.machineIdCh ?? "m-1").repeat(spec.machineIdRepeat ?? 1),
  ...(spec.sessionIdCh === undefined ? {} : { sessionId: spec.sessionIdCh.repeat(spec.sessionIdRepeat ?? 1) }),
  ...(spec.targetUserIdCh === undefined ? {} : { targetUserId: spec.targetUserIdCh.repeat(spec.targetUserIdRepeat ?? 1) }),
});

const mayExceedSpecs = [
  { name: "ordinary_machine_frame" },
  { name: "ordinary_session_frame", sessionIdCh: "s-1", targetUserIdCh: "u-1" },
  { name: "just_under", ciphertextLen: MAX_DATACHANNEL_MESSAGE_BYTES - 4096 },
  { name: "just_over", ciphertextLen: MAX_DATACHANNEL_MESSAGE_BYTES },
  { name: "routing_kilobytes", machineIdCh: "m", machineIdRepeat: 8192, sessionIdCh: "s", sessionIdRepeat: 8192 },
  // Every routing character costs six bytes once JSON-escaped, so a bound that charged them at one
  // would answer "certainly under" for a frame six times its guess.
  {
    name: "routing_all_escapes",
    machineIdCh: "", machineIdRepeat: 4096,
    sessionIdCh: "", sessionIdRepeat: 4096,
    targetUserIdCh: "", targetUserIdRepeat: 4096,
  },
  { name: "routing_multibyte", machineIdCh: "中", machineIdRepeat: 4096, sessionIdCh: "😀", sessionIdRepeat: 2048 },
  { name: "scaled_limit", ciphertextLen: MAX_DATACHANNEL_MESSAGE_BYTES, limit: 5 * 1024 * 1024 },
  // The three below exist because the seven above do not *discriminate* the bound's constants:
  // each was checked by mutating the Rust implementation, and each of the three mutations left
  // every one of those seven green. A case that cannot fail for the reason it is named for is not
  // a test of that reason.
  //
  // 1. `.length` is UTF-16 code units, not bytes. 21500 emoji are 43000 units and 86000 bytes, and
  //    43000 x 6 lands just under the ceiling while 86000 x 6 lands far over it. So a port that
  //    reached for `str::len` here answers `true` where the TypeScript answers `false` - a
  //    *safe* divergence, but a divergence, and one no smaller routing scope reveals.
  { name: "utf16_length_not_byte_length", machineIdCh: "😀", machineIdRepeat: 21_500 },
  // 2. `MAX_JSON_BYTES_PER_CHAR` is 6. 44000 control characters cost six bytes each once escaped,
  //    which is genuinely over the ceiling; charging them at one byte would answer "certainly
  //    under" for a frame that is certainly over. This is the case where the bound stops being
  //    conservative and starts being wrong.
  { name: "escapes_over_the_ceiling", machineIdCh: "", machineIdRepeat: 44_000 },
  // 3. `RELAY_FRAME_SKELETON_BYTES` is 160. A ciphertext sized so the bound clears the limit by
  //    exactly the skeleton and nothing else: without those 160 bytes the answer flips to
  //    "certainly under" for a frame whose serialization is over.
  { name: "skeleton_is_what_clears_the_limit", ciphertextLen: MAX_DATACHANNEL_MESSAGE_BYTES - 50 },
  // Two more, each sized so the bound sits on an exact boundary rather than merely near one. The
  // three above catch a constant that is *wrong*; these catch one that is *off by one*, which is
  // the shape a transcription error actually takes.
  //
  // 4. `.length` is UTF-16 units, not code points either. 30000 emoji are 30000 code points and
  //    60000 units; only the unit count clears the ceiling. Between this and
  //    `utf16_length_not_byte_length`, `.length` is pinned from both sides.
  { name: "utf16_length_not_code_points", machineIdCh: "😀", machineIdRepeat: 30_000 },
  // 5. A ciphertext sized so the bound is exactly `limit + 1`. One byte off the skeleton and the
  //    answer flips.
  { name: "skeleton_to_the_byte", ciphertextLen: MAX_DATACHANNEL_MESSAGE_BYTES - 209 },
  // 6. And one byte the other way: the bound lands exactly *on* the limit, which is not over it.
  //    With 5 this brackets the skeleton from both sides - 159 flips this case, 161 flips that one.
  { name: "skeleton_to_the_byte_under", ciphertextLen: MAX_DATACHANNEL_MESSAGE_BYTES - 210 },
];
const mayExceed = mayExceedSpecs.map((spec) => {
  const frame = build(spec);
  const limit = spec.limit;
  const answer = limit === undefined ? frameMayExceed(frame) : frameMayExceed(frame, limit);
  // What the sender would actually put on the wire, so the *implication* can be checked: a `false`
  // must mean certainly-under. The converse is deliberately not asserted anywhere.
  const wire = JSON.stringify({
    type: "relay.frame", scope: frame.sessionId === undefined ? "machine" : "session", ...frame,
  });
  const reallyExceeds = limit === undefined ? exceedsMessageLimit(wire) : exceedsMessageLimit(wire, limit);
  if (answer === false && reallyExceeds === true) {
    throw new Error(`${spec.name}: frameMayExceed said false for a frame that is over the limit`);
  }
  return {
    ...spec,
    ciphertextLen: spec.ciphertextLen ?? 1024,
    nonceLen: spec.nonceLen ?? 32,
    expected: answer,
    wireByteLength: utf8ByteLength(wire),
    wireReallyExceeds: reallyExceeds,
  };
});

/* ------------------------------------------------------------------ *
 * chunkBinaryFrame — the wire format itself
 * ------------------------------------------------------------------ */

/**
 * A header with its keys in **canonical (alphabetical) order**.
 *
 * Not cosmetic, and not a weakening of the fence — the opposite. A split's chunks carry the
 * *encoded original frame* as their payload, header JSON included, so the original header's byte
 * rendering is inside the wire format this corpus exists to pin down. `JSON.stringify` emits keys
 * in **insertion** order; `serde` emits a struct's fields in **declaration** order, and
 * `cadre-protocol`'s generated `BinaryFrameHeader` declares them alphabetically. Left alone, the
 * two encoders produce byte-different payloads for the same logical header and no digest could
 * ever agree, so the corpus would have to fall back to comparing structure and would stop being a
 * byte-level fence exactly where it matters most.
 *
 * That permutation is already settled elsewhere: `cadre-transport`'s `binary_frame` module
 * documents it and its vectors assert equal length and equal byte multiset over nine cases. It is
 * not this module's question. So the corpus writes headers in the order both encoders agree on,
 * and what remains recorded here is chunking's own behaviour rather than a re-run of that one.
 *
 * The chunk *carrier* headers are still built by the TypeScript chunker in insertion order and
 * cannot be canonicalised from here; the digest handles those by sorting keys on both sides.
 */
const H = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));

const HEADER = H({ type: "fs.readFile.chunk", requestId: "r-1", seq: 3, final: true });

/** One split, recorded exactly. `groupId` is forced so the output is reproducible. */
function splitCase(spec) {
  const payload = ramp(spec.payloadLen, spec.payloadOffset ?? 0);
  const options = { groupId: spec.groupId, ...(spec.chunkBytes === undefined ? {} : { chunkBytes: spec.chunkBytes }) };
  const envelopes = chunkBinaryFrame(spec.header, payload, options);
  if (envelopes === null) throw new Error(`${spec.name}: chunkBinaryFrame returned null`);
  // Round-trip through the receiver the TypeScript itself would use, so a case cannot record a
  // split its own reassembler refuses.
  //
  // `roundTrip: false` marks the one case where it legitimately does, and the reason is worth
  // stating rather than hiding: **the sender's ceiling and the default receiver's capacity do not
  // agree.** `chunkBinaryFrame` accepts up to MAX_CHUNK_SEQ + 1 = 65536 chunks, but the
  // reassembler charges CHUNK_OVERHEAD_BYTES = 256 per chunk against `maxMessageBytes`, whose
  // default is 8 MiB — so no group of more than floor(8 MiB / 257) = 32659 chunks can ever
  // complete, whatever its payload. The module comment says as much ("which maxMessageBytes
  // refuses long before this does"), so this is a documented consequence rather than a surprise,
  // but it means MAX_CHUNK_SEQ is *not* the operative limit at small chunk widths.
  const r = new BinaryChunkReassembler();
  let rebuilt = null;
  for (const envelope of envelopes) {
    const frame = fromBinaryEnvelope(envelope);
    if (frame === null) throw new Error(`${spec.name}: the TS decoder refused the TS encoder's envelope`);
    rebuilt = r.accept(frame) ?? rebuilt;
  }
  if (spec.roundTrip === false) {
    if (rebuilt !== null) throw new Error(`${spec.name}: expected the reassembler to refuse, but it completed`);
    return finish(spec, payload, envelopes, false);
  }
  if (rebuilt === null) throw new Error(`${spec.name}: the TS reassembler did not complete the group`);
  // Key-order-insensitive: `decodeBinaryFrame` runs the header through zod, which rebuilds the
  // object in *schema declaration* order rather than the order the sender wrote it. That is a
  // property of the receiver, not of the wire, and the Rust side reorders too (serde emits struct
  // fields in declaration order) — see `cadre-transport`'s binary_frame module comment.
  const canonical = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))));
  if (canonical(rebuilt.header) !== canonical(spec.header)) {
    throw new Error(`${spec.name}: header did not survive the round trip`);
  }
  if (hex(rebuilt.payload) !== hex(payload)) throw new Error(`${spec.name}: payload did not survive`);
  return finish(spec, payload, envelopes, true);
}

/** Record one split. Split out only so the `roundTrip: false` case can share it. */
function finish(spec, payload, envelopes, roundTrips) {
  const encoded = encodeBinaryFrame(spec.header, payload);
  const json = envelopes.map((e) => JSON.stringify(e));
  const describe = (i) => ({
    index: i,
    headerJson: JSON.stringify(envelopes[i].header),
    payloadBytes: Buffer.from(envelopes[i].payloadB64, "base64").byteLength,
    payloadB64Len: envelopes[i].payloadB64.length,
    envelopeJsonSha256: sha(json[i]),
    // The full JSON, only when it is small enough to be worth reading.
    envelopeJson: envelopes[i].payloadB64.length <= 512 ? json[i] : null,
  });
  // A rolling digest over *every* envelope, so nothing is un-fenced even when the sample below
  // records only the ends. 65536 chunks x a JSON string each is a 10 MB fixture otherwise.
  //
  // Recorded twice. `allEnvelopesSha256` is over this encoder's own output; `allEnvelopesCanonical`
  // is over the same envelopes with every object's keys **sorted**, and that is the one a Rust
  // reader can reproduce: `JSON.stringify` emits keys in insertion order while serde emits them in
  // struct-declaration order, so the raw digests cannot agree even when the two encoders agree
  // completely. Sorting removes exactly that difference and nothing else - JSON object key order
  // carries no meaning and both ends parse rather than pattern-match the header. Every positional
  // span (the base64 payload, the encoded frame) is still compared byte for byte.
  const sortDeep = (v) => Array.isArray(v)
    ? v.map(sortDeep)
    : (v !== null && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])]))
      : v);
  const canonical = createHash("sha256");
  for (const e of envelopes) canonical.update(JSON.stringify(sortDeep(e)), "utf8");
  const rolling = createHash("sha256");
  for (const s of json) rolling.update(s, "utf8");
  const sampled = json.length <= 16
    ? [...json.keys()]
    : [0, 1, 2, json.length - 3, json.length - 2, json.length - 1];

  return {
    name: spec.name, why: spec.why,
    header: spec.header,
    payloadLen: spec.payloadLen,
    payloadOffset: spec.payloadOffset ?? 0,
    chunkBytes: spec.chunkBytes ?? null,
    groupId: spec.groupId,
    // The encoded frame being split — magic, header JSON and payload as one byte string. Fenced by
    // digest so the Rust encoder is checked against the same input the TS chunker sliced.
    encodedLen: encoded.byteLength,
    encodedSha256: shaBytes(encoded),
    count: envelopes.length,
    allEnvelopesSha256: rolling.digest("hex"),
    allEnvelopesCanonicalSha256: canonical.digest("hex"),
    chunksAreSampled: json.length > 16,
    chunks: sampled.map(describe),
    /** Whether a *default* reassembler completes this split. See the note in `splitCase`. */
    defaultReassemblerCompletes: roundTrips,
  };
}

const splits = [
  splitCase({
    name: "empty_payload", why: "one final chunk even with nothing to carry",
    header: HEADER, payloadLen: 0, groupId: "chk-fixed-1",
  }),
  splitCase({
    name: "single_chunk_small", why: "under the budget: one chunk, final, seq 0",
    header: HEADER, payloadLen: 100, groupId: "chk-fixed-2",
  }),
  splitCase({
    name: "explicit_chunk_bytes_7", why: "an odd width, so no chunk boundary lands on a base64 group",
    header: HEADER, payloadLen: 50, chunkBytes: 7, groupId: "chk-fixed-3",
  }),
  splitCase({
    name: "exact_multiple", why: "payload an exact multiple of the width: no short tail",
    header: HEADER, payloadLen: 40, chunkBytes: 10, groupId: "chk-fixed-4",
  }),
  splitCase({
    name: "one_over_multiple", why: "a one-byte final chunk, the narrowest tail there is",
    header: HEADER, payloadLen: 41, chunkBytes: 10, groupId: "chk-fixed-5",
  }),
  splitCase({
    name: "one_mib_default_budget", why: "the production case: 1 MiB at the derived 128 KiB budget",
    header: HEADER, payloadLen: 1024 * 1024, groupId: "chk-fixed-6",
  }),
  splitCase({
    name: "with_routing_scope", why: "machineId/sessionId are copied onto every carrier",
    header: H({ ...HEADER, machineId: "m-1", sessionId: "s-1" }), payloadLen: 300_000, groupId: "chk-fixed-7",
  }),
  splitCase({
    name: "huge_routing_scope_shrinks_the_chunk",
    why: "a 60 KB machineId is legal; the budget must shrink rather than emit oversized chunks",
    header: H({ ...HEADER, machineId: "m".repeat(60_000) }), payloadLen: 1024 * 1024, groupId: "chk-fixed-8",
  }),
  // A ladder of routing scopes that all force the budget below the requested 128 KiB. One case is
  // not enough: the derived width is `floor(x / (16/9))`, so a one-byte change to
  // WIRE_CONSTANT_BYTES moves it by 0.5625 and lands on the same integer for most inputs. Six
  // widths spread across the range means at least one of them crosses. Verified by mutation:
  // 1024 -> 1023 leaves the single 60 KB case green and turns these red.
  ...[10_000, 20_000, 33_333, 41_111, 47_777, 55_555].map((n, i) => splitCase({
    name: `budget_ladder_${n}`,
    why: "the derived width at one more routing size, so the constants cannot drift by a byte",
    header: H({ ...HEADER, machineId: "m".repeat(n) }), payloadLen: 400_000,
    groupId: `chk-ladder-${i}`,
  })),
  // Non-ASCII *and* large enough to shrink. `routingBytes` is a BYTE count; the 1000-character
  // case below leaves the width at the full 128 KiB, so it never notices a port that counted
  // characters. 30000 two-byte characters is 60000 bytes and does.
  splitCase({
    name: "non_ascii_routing_scope_that_shrinks",
    why: "60000 bytes of routing in 30000 characters: a character count would over-budget by 26 KB",
    header: H({ ...HEADER, machineId: "ä".repeat(30_000) }), payloadLen: 600_000,
    groupId: "chk-fixed-12",
  }),
  splitCase({
    name: "non_ascii_routing_scope",
    why: "routingBytes is a BYTE count: 'ä' is two, so a character count would over-budget",
    header: H({ ...HEADER, machineId: "ä".repeat(1000), sessionId: "€".repeat(1000) }),
    payloadLen: 400_000, groupId: "chk-fixed-9",
  }),
  splitCase({
    name: "at_max_seq_boundary",
    why: "exactly MAX_CHUNK_SEQ + 1 chunks is accepted; one more is not (see the null cases)",
    // It is the **encoded frame** that is sliced, not the payload, so the boundary payload is
    // 65536 minus the 8-byte prefix and the header JSON. Getting this wrong is how a test that
    // means to sit on the boundary ends up one chunk past it and passes for the wrong reason.
    header: HEADER, payloadLen: MAX_CHUNK_SEQ + 1 - 8 - Buffer.byteLength(JSON.stringify(HEADER), "utf8"),
    chunkBytes: 1, groupId: "chk-fixed-10", roundTrip: false,
  }),
  splitCase({
    name: "payload_that_looks_like_a_frame",
    why: "the split is over opaque bytes; a payload containing CDR1 must not resync anything",
    header: HEADER, payloadLen: 5000, payloadOffset: 0x43, chunkBytes: 64, groupId: "chk-fixed-11",
  }),
];

/** The exact chunk width the budget derivation chose, per case — the float arithmetic's output. */
const budgets = splits.map((s) => ({
  name: s.name,
  firstChunkBytes: s.chunks[0].payloadBytes,
  lastChunkBytes: s.chunks[s.chunks.length - 1].payloadBytes,
  count: s.count,
}));

/* ---- splits the TypeScript REFUSES ---- */
const nulls = [];
const refuse = (name, why, header, payloadLen, options) => {
  const got = chunkBinaryFrame(header, ramp(payloadLen), options ?? {});
  if (got !== null) throw new Error(`${name}: chunkBinaryFrame did not refuse (${got.length} chunks)`);
  nulls.push({ name, why, header, payloadLen, options: options ?? {} });
};
refuse("nested_chunk", "a transport.chunk is never chunked again",
  H({ type: TRANSPORT_CHUNK, requestId: "chk-1", seq: 0, final: true }), 10);
refuse("zero_chunk_bytes", "a non-positive width would loop forever", HEADER, 10, { chunkBytes: 0 });
refuse("negative_chunk_bytes", "same", HEADER, 10, { chunkBytes: -1 });
refuse("fractional_chunk_bytes", "not an integer: a caller bug, not something to round",
  HEADER, 10, { chunkBytes: 1.5 });
refuse("nan_chunk_bytes", "NaN fails Number.isInteger", HEADER, 10, { chunkBytes: NaN });
// Exactly one byte past the accepted boundary above, so this refusal fences the ceiling itself
// rather than being refused for being enormous.
refuse("over_seq_ceiling", "one chunk past MAX_CHUNK_SEQ; the receiver would refuse the tail",
  HEADER, MAX_CHUNK_SEQ + 2 - 8 - Buffer.byteLength(JSON.stringify(HEADER), "utf8"), { chunkBytes: 1 });
refuse("header_over_encode_cap", "a header the binary frame encoder refuses has nothing to split",
  H({ ...HEADER, contentType: "x".repeat(70 * 1024) }), 10);
// A routing scope large enough that the derived budget goes non-positive: the floor is the only
// path left, and emitting several still-oversized chunks would be worse than refusing.
refuse("routing_scope_leaves_no_budget", "the routing scope alone will not fit under the ceiling",
  H({ ...HEADER, machineId: "m".repeat(63_000), sessionId: "s".repeat(63_000) }), 1024);

/* ------------------------------------------------------------------ *
 * BinaryChunkReassembler — the receiver's decisions, recorded
 * ------------------------------------------------------------------ */

/**
 * Every step's payload is a **spec**, not a byte string, and both sides materialise it the same
 * way. Recording lengths alone would be worthless: a group only completes into a decodable frame
 * if its chunks are the real slices of a real encoded frame, so a reader that fed
 * `ramp(recordedLength)` would exercise the failure path for every completion in the corpus and
 * pass while doing so.
 *
 * Kinds:
 * - `ramp`   — `(i + offset) % 251`, `length` bytes.
 * - `split`  — the payload of chunk `index` of `chunkBinaryFrame(header, ramp(payloadLen), ...)`,
 *              optionally truncated to `take` bytes (which is how a "wrong width" chunk is built).
 * - `frame`  — `encodeBinaryFrame(header, ramp(payloadLen))`, for the nested-chunk case.
 */
function materialise(spec) {
  if (spec.kind === "ramp") return ramp(spec.length, spec.offset ?? 0);
  if (spec.kind === "frame") return encodeBinaryFrame(spec.header, ramp(spec.payloadLen, 0));
  if (spec.kind === "split") {
    const envelopes = chunkBinaryFrame(spec.header, ramp(spec.payloadLen, 0), {
      groupId: spec.groupId, ...(spec.chunkBytes == null ? {} : { chunkBytes: spec.chunkBytes }),
    });
    if (envelopes === null) throw new Error(`materialise: split refused for ${spec.groupId}`);
    const frame = fromBinaryEnvelope(envelopes[spec.index]);
    const payload = frame.payload;
    return spec.take == null ? payload : payload.subarray(0, spec.take);
  }
  throw new Error(`materialise: unknown kind ${spec.kind}`);
}

/** The carrier header chunk `index` of a split would have, so a step can start from it and lie. */
function splitHeader(spec, index, overrides = {}) {
  const envelopes = chunkBinaryFrame(spec.header, ramp(spec.payloadLen, 0), {
    groupId: spec.groupId, ...(spec.chunkBytes == null ? {} : { chunkBytes: spec.chunkBytes }),
  });
  if (envelopes === null) throw new Error(`splitHeader: split refused for ${spec.groupId}`);
  return { ...envelopes[index].header, ...overrides };
}

/** How many chunks a split produces, so a case can iterate them without materialising twice. */
function splitCount(spec) {
  const envelopes = chunkBinaryFrame(spec.header, ramp(spec.payloadLen, 0), {
    groupId: spec.groupId, ...(spec.chunkBytes == null ? {} : { chunkBytes: spec.chunkBytes }),
  });
  if (envelopes === null) throw new Error(`splitCount: split refused for ${spec.groupId}`);
  return envelopes.length;
}

function reassemble(spec) {
  const drops = [];
  const clock = { t: spec.startClock ?? 1_000_000 };
  const limits = { ...(spec.limits ?? {}), onDrop: (reason) => drops.push(reason) };
  if (spec.useClock) limits.now = () => clock.t;
  const r = new BinaryChunkReassembler(limits);

  const steps = [];
  for (const step of spec.steps) {
    if (step.advanceClock !== undefined) clock.t += step.advanceClock;
    const payload = materialise(step.payload);
    const frame = { header: step.header, payload };
    const before = drops.length;
    const out = r.accept(frame);
    steps.push({
      label: step.label,
      advanceClock: step.advanceClock ?? null,
      header: step.header,
      payload: step.payload,
      payloadBytes: payload.byteLength,
      completed: out === null ? null : {
        header: out.header,
        payloadBytes: out.payload.byteLength,
        payloadSha256: shaBytes(out.payload),
      },
      pendingGroups: r.pendingGroups,
      pendingBytes: r.pendingBytes,
      drops: drops.slice(before),
    });
  }
  return {
    name: spec.name, why: spec.why,
    limits: spec.limits ?? {},
    useClock: !!spec.useClock,
    startClock: spec.startClock ?? 1_000_000,
    steps,
  };
}

/** A split, named once and referred to by every step that draws a chunk from it. */
const split = (groupId, header, payloadLen, chunkBytes = null) =>
  ({ kind: "split", groupId, header, payloadLen, chunkBytes });

const chunkStep = (source, index, overrides = {}, take = null) => ({
  label: `chunk ${index}${Object.keys(overrides).length ? " (altered)" : ""}`,
  header: splitHeader(source, index, overrides),
  payload: { ...source, index, take },
});

const rawStep = (label, header, length, offset = 0) => ({
  label, header, payload: { kind: "ramp", length, offset },
});

const reassemblerCases = [];

/* ---- arrival order ---- */
{
  const source = split("chk-r-1", HEADER, 400_000);
  const count = splitCount(source);
  const orders = {
    in_order: [...Array(count).keys()],
    reverse_order: [...Array(count).keys()].reverse(),
    shuffled_order: [2, 0, 3, 1].filter((i) => i < count),
  };
  if (orders.shuffled_order.length !== count) throw new Error("the shuffle does not cover the split");
  for (const [name, order] of Object.entries(orders)) {
    reassemblerCases.push(reassemble({
      name, why: `chunks arriving ${name.replace(/_/g, " ")}`,
      steps: order.map((i) => chunkStep(source, i)),
    }));
  }
}

/* ---- contradictions ---- */
{
  const source = split("chk-r-2", HEADER, 400_000);
  const count = splitCount(source);

  reassemblerCases.push(reassemble({
    name: "unchunked_passes_through", why: "a frame this module never produced is returned as-is",
    steps: [rawStep("plain", HEADER, 10), chunkStep(source, 0)],
  }));

  reassemblerCases.push(reassemble({
    name: "duplicate_index_drops_the_group", why: "a repeated index is a contradiction, not a retry",
    steps: [
      chunkStep(source, 0),
      { ...chunkStep(source, 0), label: "chunk 0 again" },
      ...[...Array(count - 1).keys()].map((i) => ({
        ...chunkStep(source, i + 1), label: `chunk ${i + 1} after the drop`,
      })),
    ],
  }));

  reassemblerCases.push(reassemble({
    name: "two_finals_drop_the_group", why: "two different final indices cannot both be last",
    steps: [chunkStep(source, 1, { final: true }), chunkStep(source, 2, { final: true })],
  }));

  reassemblerCases.push(reassemble({
    name: "final_below_a_seen_chunk", why: "would leave the group permanently incomplete",
    steps: [chunkStep(source, 2), chunkStep(source, 0, { final: true })],
  }));

  reassemblerCases.push(reassemble({
    name: "chunk_past_a_known_final", why: "index 2 cannot exist when 1 was declared last",
    steps: [chunkStep(source, 1, { final: true }), chunkStep(source, 2)],
  }));

  reassemblerCases.push(reassemble({
    name: "mismatched_widths", why: "an interior chunk of another width belongs to another slicing",
    steps: [chunkStep(source, 0), { ...chunkStep(source, 1, {}, 1000), label: "narrow chunk 1" }],
  }));

  reassemblerCases.push(reassemble({
    name: "final_wider_than_its_interiors",
    why: "the last chunk is never wider than the width the group was sliced at",
    steps: [
      chunkStep(split("chk-r-w", HEADER, 4000, 100), 0),
      {
        label: "a 200-byte final among 100-byte chunks",
        header: { type: TRANSPORT_CHUNK, requestId: "chk-r-w", seq: 1, final: true },
        payload: { kind: "ramp", length: 200 },
      },
    ],
  }));

  reassemblerCases.push(reassemble({
    name: "interior_narrower_than_the_final",
    why: "an interior chunk below the final's width cannot be part of one uniform slicing",
    steps: [
      {
        label: "final at 100 bytes",
        header: { type: TRANSPORT_CHUNK, requestId: "chk-r-n", seq: 5, final: true },
        payload: { kind: "ramp", length: 100 },
      },
      {
        label: "an interior of 50 bytes",
        header: { type: TRANSPORT_CHUNK, requestId: "chk-r-n", seq: 1, final: false },
        payload: { kind: "ramp", length: 50 },
      },
    ],
  }));

  reassemblerCases.push(reassemble({
    name: "unusable_seq_opens_nothing", why: "a missing or out-of-range seq is refused before a group exists",
    steps: [
      rawStep("seq absent", { type: TRANSPORT_CHUNK, requestId: "r-x" }, 64),
      rawStep("seq over ceiling", { type: TRANSPORT_CHUNK, requestId: "r-x", seq: MAX_CHUNK_SEQ + 1, final: false }, 64),
      // `seq: -1` is rejected by the *binary frame schema* before chunking ever sees it, so this
      // step exercises `accept`'s own guard on a value the schema would not have delivered. It is
      // recorded because the guard exists and a port that dropped it would be untested otherwise.
      rawStep("seq negative", { type: TRANSPORT_CHUNK, requestId: "r-x", seq: -1, final: false }, 64),
    ],
  }));

  reassemblerCases.push(reassemble({
    name: "not_a_binary_frame", why: "a complete group whose bytes are not a frame is discarded",
    steps: [rawStep("junk", { type: TRANSPORT_CHUNK, requestId: "junk", seq: 0, final: true }, 64)],
  }));

  reassemblerCases.push(reassemble({
    name: "nested_chunk_refused", why: "a chunk carrying a chunk would let one message unfold into many",
    steps: [{
      label: "outer",
      header: { type: TRANSPORT_CHUNK, requestId: "outer", seq: 0, final: true },
      payload: {
        kind: "frame",
        header: H({ type: TRANSPORT_CHUNK, requestId: "inner", seq: 0, final: true }),
        payloadLen: 16,
      },
    }],
  }));
}

/* ---- interleaving and eviction fairness ---- */
{
  const a = split("chk-r-a", H({ ...HEADER, requestId: "r-a" }), 400_000);
  const b = split("chk-r-b", H({ ...HEADER, requestId: "r-b" }), 400_000);
  const countA = splitCount(a);
  const countB = splitCount(b);

  const steps = [];
  for (let i = 0; i < Math.max(countA, countB); i += 1) {
    if (i < countA) steps.push({ ...chunkStep(a, i), label: `a ${i}` });
    if (i < countB) steps.push({ ...chunkStep(b, i), label: `b ${i}` });
  }
  reassemblerCases.push(reassemble({
    name: "interleaved_groups", why: "two transfers on one channel never touch", steps,
  }));

  reassemblerCases.push(reassemble({
    name: "rejected_chunk_evicts_only_its_own_group",
    why: "every contradiction is decided before makeRoom is allowed to evict anything",
    limits: { maxTotalBytes: 4 * (128 * 1024 + 1024) },
    steps: [
      { ...chunkStep(a, 0), label: "a 0" },
      { ...chunkStep(a, 1), label: "a 1" },
      { ...chunkStep(b, 0), label: "b 0" },
      { ...chunkStep(a, 0), label: "a 0 duplicate" },
      ...[...Array(countB - 1).keys()].map((i) => ({ ...chunkStep(b, i + 1), label: `b ${i + 1}` })),
    ],
  }));
}

/* ---- the caps ---- */
{
  const source = split("chk-r-cap", HEADER, 1024 * 1024);
  reassemblerCases.push(reassemble({
    name: "per_message_cap", why: "a 1 MiB message against a 200 KB cap never completes and never exceeds it",
    limits: { maxMessageBytes: 200_000 },
    steps: [...Array(splitCount(source)).keys()].map((i) => chunkStep(source, i)),
  }));
}
{
  const steps = [];
  for (let g = 0; g < 20; g += 1) {
    const source = split(`chk-r-t-${g}`, H({ ...HEADER, requestId: `r-${g}` }), 400_000);
    const count = splitCount(source);
    for (let i = 0; i < count - 1; i += 1) steps.push({ ...chunkStep(source, i), label: `g${g} chunk ${i}` });
  }
  reassemblerCases.push(reassemble({
    name: "total_bytes_cap", why: "20 transfers, none completed: the shape of a peer trying to grow the map",
    limits: { maxTotalBytes: 600_000, maxGroups: 100 }, steps,
  }));
}
{
  const steps = [];
  for (let g = 0; g < 12; g += 1) {
    const source = split(`chk-r-g-${g}`, H({ ...HEADER, requestId: `r-${g}` }), 400_000);
    steps.push({ ...chunkStep(source, 0), label: `g${g} first` });
  }
  reassemblerCases.push(reassemble({
    name: "group_count_cap", why: "never more than maxGroups groups, least-recently-touched evicted first",
    limits: { maxGroups: 4 }, steps,
  }));
}
{
  const source = split("chk-r-huge", HEADER, 400_000);
  reassemblerCases.push(reassemble({
    name: "chunk_larger_than_the_whole_budget",
    why: "refused outright rather than evicting its way to a fit it can never have",
    limits: { maxTotalBytes: 1000, maxMessageBytes: 10_000 },
    steps: [chunkStep(source, 0)],
  }));
  reassemblerCases.push(reassemble({
    name: "no_room_for_a_new_group",
    why: "maxTotalBytes below one chunk's charge: refused without opening a group at all",
    limits: { maxTotalBytes: 1000, maxMessageBytes: 10_000_000 },
    steps: [chunkStep(source, 0)],
  }));
}

/* ---- the TTL sweep ---- */
{
  const gone = split("chk-r-gone", H({ ...HEADER, requestId: "gone" }), 400_000);
  const live = split("chk-r-live", H({ ...HEADER, requestId: "live" }), 400_000);
  reassemblerCases.push(reassemble({
    name: "ttl_sweep_on_a_later_chunk", why: "a vanished peer ages out with no timer to leak",
    limits: { ttlMs: 1000 }, useClock: true,
    steps: [
      { ...chunkStep(gone, 0), label: "gone 0" },
      { ...chunkStep(live, 0), label: "live 0 after the ttl", advanceClock: 1001 },
    ],
  }));
  reassemblerCases.push(reassemble({
    name: "ttl_sweep_on_ordinary_traffic", why: "the sweep runs before the pass-through early return",
    limits: { ttlMs: 1000 }, useClock: true,
    steps: [
      { ...chunkStep(gone, 0), label: "gone 0" },
      { ...rawStep("an unchunked frame after the ttl", HEADER, 10), advanceClock: 1001 },
    ],
  }));
  reassemblerCases.push(reassemble({
    name: "ttl_boundary_is_inclusive",
    why: "`touched <= deadline` — exactly ttlMs is expired. A `<` would keep it one tick longer.",
    limits: { ttlMs: 1000 }, useClock: true,
    steps: [
      { ...chunkStep(gone, 0), label: "gone 0" },
      { ...rawStep("exactly ttlMs later", HEADER, 10), advanceClock: 1000 },
    ],
  }));
  reassemblerCases.push(reassemble({
    name: "ttl_boundary_one_tick_early",
    why: "one millisecond short of the ttl keeps the group; the pair brackets the comparison",
    limits: { ttlMs: 1000 }, useClock: true,
    steps: [
      { ...chunkStep(gone, 0), label: "gone 0" },
      { ...rawStep("one tick before the ttl", HEADER, 10), advanceClock: 999 },
    ],
  }));
}

/* ---- floods and unusable limits ---- */
{
  const steps = [];
  for (let g = 0; g < 4; g += 1) {
    for (let seq = 0; seq < 200; seq += 1) {
      steps.push({
        label: `empty g${g} s${seq}`,
        header: { type: TRANSPORT_CHUNK, requestId: `r-${g}`, seq, final: false },
        payload: { kind: "ramp", length: 0 },
      });
    }
  }
  reassemblerCases.push(reassemble({
    name: "empty_chunk_flood", why: "CHUNK_OVERHEAD_BYTES turns the byte caps into chunk caps",
    limits: { maxTotalBytes: 64 * 1024, maxGroups: 16 }, steps,
  }));
}
{
  // `positiveLimit`'s five cases. NaN and Infinity default; 0, -5 and 0.5 clamp to **1**, which is
  // not what the TypeScript's own test comment ("the default, not unbounded") says — an assertion
  // of `<= 16` is satisfied by both. The recorded drop text says which actually happened.
  for (const [label, maxGroups] of [["nan", NaN], ["zero", 0], ["negative", -5], ["fractional", 0.5], ["infinite", Infinity]]) {
    const steps = [];
    for (let g = 0; g < 40; g += 1) {
      steps.push({
        label: `g${g}`,
        header: { type: TRANSPORT_CHUNK, requestId: `r-${g}`, seq: 0, final: false },
        payload: { kind: "ramp", length: 0 },
      });
    }
    reassemblerCases.push(reassemble({
      name: `unusable_max_groups_${label}`, why: "an unusable cap defaults or clamps; it never disables the cap",
      limits: { maxGroups, maxTotalBytes: 1024 * 1024 }, steps,
    }));
  }
}
{
  reassemblerCases.push(reassemble({
    name: "message_cap_boundary",
    why: "the cap is charged over payload + per-chunk overhead, so the boundary shifts by 256 a chunk",
    limits: { maxMessageBytes: 1000 },
    steps: [
      rawStep("744 bytes: charge is exactly 1000", { type: TRANSPORT_CHUNK, requestId: "cap-a", seq: 0, final: false }, 744),
      rawStep("745 bytes: charge is 1001", { type: TRANSPORT_CHUNK, requestId: "cap-b", seq: 0, final: false }, 745),
    ],
  }));
}

/** How many drops one reassembler reports before it goes quiet, measured rather than imported. */
let dropCalls = 0;
{
  const r = new BinaryChunkReassembler({ onDrop: () => { dropCalls += 1; throw new Error("the log is on fire"); } });
  for (let i = 0; i < 500; i += 1) {
    r.accept({ header: { type: TRANSPORT_CHUNK, requestId: `r-${i}`, seq: MAX_CHUNK_SEQ + 1, final: false }, payload: ramp(4) });
  }
}

process.stdout.write(JSON.stringify({
  note: "Generated by emit-ts-vectors.mjs against the real @cadre/transport build. Do not hand-edit.",
  constants: {
    MAX_DATACHANNEL_MESSAGE_BYTES, CHUNK_PAYLOAD_BYTES, MAX_CHUNK_SEQ, TRANSPORT_CHUNK,
    DROP_REPORT_BUDGET: dropCalls,
  },
  utf8, exceeds: exceedsCases, frameMayExceed: mayExceed,
  splits, budgets, nulls, reassembler: reassemblerCases,
}, null, 1) + "\n");
