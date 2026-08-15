/**
 * Emits `ts-transport-vectors.json` by running the **real** TypeScript codec.
 *
 * Not a re-implementation: this imports `@cadre/transport`'s built `dist/index.js` and calls
 * `encodeBinaryFrame` / `base64Encode` / `toBinaryEnvelope` / `encodeFrame` — the same functions the
 * daemon and the desktop client run. A hand-written fixture would only prove the Rust agrees with
 * whatever the author believed the TypeScript did, which is precisely the belief a wire-format fence
 * exists to distrust.
 *
 * Run it from a checkout that has `node_modules` and a built `packages/transport/dist`:
 *
 *   node crates/cadre-transport/tests/vectors/emit-ts-vectors.mjs \
 *        <repo-with-node_modules> > crates/cadre-transport/tests/vectors/ts-transport-vectors.json
 *
 * The argument exists because a git worktree has neither: the sources are byte-identical (verified
 * with `md5sum` over `tr -d '\r'`), so the emitter is pointed at whichever checkout is installed.
 */
import { pathToFileURL } from "node:url";
import path from "node:path";

const repo = process.argv[2] ?? path.resolve(import.meta.dirname, "../../../..");
const dist = pathToFileURL(path.join(repo, "packages/transport/dist/index.js")).href;
const {
  BINARY_FRAME_MAGIC, BINARY_FRAME_PREFIX_BYTES, MAX_HEADER_BYTES,
  encodeBinaryFrame, decodeBinaryFrame, base64Encode, base64Decode,
  toBinaryEnvelope, encodeFrame, decodeClientFrame, decodeDaemonFrame,
} = await import(dist);

const hex = (u8) => Buffer.from(u8).toString("hex");
const bytes = (...v) => Uint8Array.from(v);

/** A payload with every byte value, so a decoder that mangles one is caught. */
const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);

const frameCases = [
  {
    name: "canonical_fs_chunk",
    why: "the header literal used throughout binary-frame.test.ts",
    header: { type: "fs.readFile.chunk", requestId: "r-1", seq: 0, final: true },
    payload: bytes(0, 1, 2, 253, 254, 255),
  },
  {
    name: "empty_payload",
    why: "length is implied by the message, so an empty payload must still decode",
    header: { type: "fs.readFile.chunk", requestId: "r-1", seq: 0, final: true },
    payload: new Uint8Array(0),
  },
  {
    name: "payload_starts_with_magic",
    why: "the decoder must not re-sync on a payload that looks like a frame",
    header: { type: "fs.readFile.chunk", requestId: "r-1", seq: 0, final: true },
    payload: Uint8Array.from([...BINARY_FRAME_MAGIC, 0, 0, 0, 0, 1, 2, 3]),
  },
  {
    name: "minimal_header",
    why: "only the two required fields; every optional absent",
    header: { type: "x", requestId: "r" },
    payload: bytes(0x41),
  },
  {
    name: "all_optionals",
    why: "every field the schema allows, so field-order and omission rules are both exercised",
    header: {
      type: "pty.snapshot", requestId: "r-9", machineId: "m-1", sessionId: "s-1",
      seq: 7, final: false, contentType: "application/octet-stream", error: "EACCES",
      cols: 120, rows: 40, truncated: true,
    },
    payload: allBytes,
  },
  {
    name: "non_ascii_header",
    why: "headerLen counts BYTES, not characters: 'é' and '→' and an emoji are 2/3/4 bytes each",
    header: { type: "fs.readFile.chunk", requestId: "r-é→🙂", contentType: "text/plain; charset=é" },
    payload: bytes(1),
  },
  {
    name: "escaped_header",
    why: "JSON escaping of quote/backslash/newline/tab/control must agree byte-for-byte",
    header: { type: "fs.readFile.chunk", requestId: 'q"\\\n\t\u0001\u001f' },
    payload: bytes(2),
  },
  {
    name: "shell_without_session",
    why: "the shell.* refinement forbids sessionId; without it the same frame is legal",
    header: { type: "shell.output", requestId: "r-2", seq: 3 },
    payload: bytes(3, 4),
  },
  {
    name: "large_payload_64k",
    why: "a payload longer than the 64 KiB header cap, to catch a decoder that bounds the wrong span",
    header: { type: "fs.readFile.chunk", requestId: "r-big", seq: 1, final: false },
    payload: Uint8Array.from({ length: 65_600 }, (_, i) => (i * 31) % 256),
  },
];

const frames = frameCases.map((c) => {
  const encoded = encodeBinaryFrame(c.header, c.payload);
  const round = decodeBinaryFrame(encoded);
  if (round === null) throw new Error(`${c.name}: the TS decoder rejected the TS encoder's own frame`);
  return {
    name: c.name, why: c.why,
    header: c.header,
    headerJson: JSON.stringify(c.header),
    headerBytes: Buffer.byteLength(JSON.stringify(c.header), "utf8"),
    payloadHex: hex(c.payload),
    frameHex: hex(encoded),
  };
});

/* ---- frames the TS decoder REFUSES. Each is built here so the bytes are exact. ---- */
const good = encodeBinaryFrame(frameCases[0].header, bytes(1, 2, 3));
const rejects = [];
const reject = (name, why, u8) => {
  if (decodeBinaryFrame(u8) !== null) throw new Error(`${name}: the TS decoder accepted it`);
  rejects.push({ name, why, frameHex: hex(u8) });
};
reject("empty", "shorter than the 8-byte prefix", new Uint8Array(0));
reject("too_short", "3 bytes: not even the magic", bytes(1, 2, 3));
reject("prefix_only_no_magic", "8 bytes of zeroes: right length, wrong magic", new Uint8Array(8));
{
  const wrong = good.slice(); wrong[0] = 0x58;
  reject("wrong_magic", "'X' for 'C'", wrong);
}
reject("truncated_header", "declared header runs past the end of the buffer", good.subarray(0, good.byteLength - 20));
{
  const bogus = good.slice();
  new DataView(bogus.buffer, bogus.byteOffset, bogus.byteLength).setUint32(4, MAX_HEADER_BYTES + 1);
  reject("oversized_declared_header", "headerLen over the 64 KiB cap, refused before allocating", bogus);
}
{
  const bogus = good.slice();
  new DataView(bogus.buffer, bogus.byteOffset, bogus.byteLength).setUint32(4, 0xffffffff);
  reject("headerlen_uint32_max", "0xFFFFFFFF must not wrap or panic", bogus);
}
{
  const headerLen = JSON.stringify(frameCases[0].header).length;
  const notJson = encodeBinaryFrame(frameCases[0].header, bytes(1));
  notJson[BINARY_FRAME_PREFIX_BYTES + headerLen - 1] = 0x2c; // '}' -> ','
  reject("header_not_json", "unterminated object", notJson);
}
const rawHeaderFrame = (json) => {
  const h = Buffer.from(json, "utf8");
  const out = new Uint8Array(BINARY_FRAME_PREFIX_BYTES + h.byteLength);
  out.set(BINARY_FRAME_MAGIC, 0);
  new DataView(out.buffer).setUint32(4, h.byteLength);
  out.set(h, BINARY_FRAME_PREFIX_BYTES);
  return out;
};
reject("header_missing_type", "schema requires `type`", rawHeaderFrame(JSON.stringify({ requestId: "r-1" })));
reject("header_missing_request_id", "schema requires `requestId`", rawHeaderFrame(JSON.stringify({ type: "x" })));
reject("header_empty_type", "`type` is min(1)", rawHeaderFrame(JSON.stringify({ type: "", requestId: "r" })));
reject("header_empty_request_id", "`requestId` is min(1)", rawHeaderFrame(JSON.stringify({ type: "x", requestId: "" })));
reject("header_negative_seq", "`seq` is a non-negative integer", rawHeaderFrame(JSON.stringify({ type: "x", requestId: "r", seq: -1 })));
reject("header_fractional_seq", "`seq` is an integer", rawHeaderFrame(JSON.stringify({ type: "x", requestId: "r", seq: 1.5 })));
reject("header_cols_zero", "`cols` is positive", rawHeaderFrame(JSON.stringify({ type: "x", requestId: "r", cols: 0 })));
reject("header_cols_over_max", "`cols` is capped at 1000 so a header cannot size an allocation", rawHeaderFrame(JSON.stringify({ type: "x", requestId: "r", cols: 1001 })));
reject("header_rows_over_max", "`rows` is capped at 1000", rawHeaderFrame(JSON.stringify({ type: "x", requestId: "r", rows: 1001 })));
reject("header_empty_content_type", "`contentType` is min(1) when present", rawHeaderFrame(JSON.stringify({ type: "x", requestId: "r", contentType: "" })));
reject("header_shell_with_session", "a shell.* frame may never carry sessionId", rawHeaderFrame(JSON.stringify({ type: "shell.output", requestId: "r", sessionId: "s-1" })));
reject("header_wrong_type_for_seq", "`seq` must be a number, not a numeric string", rawHeaderFrame(JSON.stringify({ type: "x", requestId: "r", seq: "0" })));
{
  const frame = rawHeaderFrame(JSON.stringify({ type: "x", requestId: "r" }));
  frame[BINARY_FRAME_PREFIX_BYTES + 10] = 0x80; // lone continuation byte inside the JSON
  reject("header_invalid_utf8", "a fatal UTF-8 decoder refuses rather than repairing with U+FFFD", frame);
}
{
  // The case above is refused by *either* a fatal decoder or the JSON parser, because the byte it
  // corrupts is structural (a closing quote). This one corrupts a byte **inside a string value**,
  // so a lenient decoder produces `requestId: "r�"` — valid JSON, non-empty, schema-clean.
  // Only a fatal decoder refuses it, which makes it the vector that actually fences `fatal: true`.
  const json = JSON.stringify({ type: "x", requestId: "rZ" });
  const frame = rawHeaderFrame(json);
  frame[BINARY_FRAME_PREFIX_BYTES + json.indexOf("rZ") + 1] = 0x80;
  reject("header_lossy_utf8_would_be_valid_json", "only a fatal UTF-8 decoder refuses this one", frame);
}
{
  // `headerLen` over the cap on a buffer that is **long enough to contain it**. The
  // `oversized_declared_header` case above is also caught by the truncation check, so it does not
  // fence the cap itself; this one can only be refused by the cap. Fenced by mutation: dropping
  // `header_len > MAX_HEADER_BYTES` leaves every other vector green.
  // The header span must itself be **valid, schema-clean JSON** of exactly MAX+1 bytes, or the
  // JSON parser refuses it first and the cap is still unfenced. So the padding goes inside a
  // string field rather than after the closing brace.
  const shell = JSON.stringify({ type: "x", requestId: "" });
  const filler = "x".repeat(MAX_HEADER_BYTES + 1 - Buffer.byteLength(shell, "utf8"));
  const json = JSON.stringify({ type: "x", requestId: filler });
  if (Buffer.byteLength(json, "utf8") !== MAX_HEADER_BYTES + 1) throw new Error("header length arithmetic");
  const h = Buffer.from(json, "utf8");
  const big = new Uint8Array(BINARY_FRAME_PREFIX_BYTES + h.byteLength + 16);
  big.set(BINARY_FRAME_MAGIC, 0);
  new DataView(big.buffer).setUint32(4, h.byteLength);
  big.set(h, BINARY_FRAME_PREFIX_BYTES);
  reject("oversized_header_len_with_room_for_it", "over the cap, valid JSON, and the buffer holds it — only the cap refuses it", big);
}

/** Headers the schema accepts although a reader might expect otherwise. */
const accepts = [];
const accept = (name, why, header) => {
  const u8 = rawHeaderFrame(JSON.stringify(header));
  const got = decodeBinaryFrame(u8);
  if (got === null) throw new Error(`${name}: the TS decoder refused it`);
  accepts.push({ name, why, frameHex: hex(u8), header: got.header });
};
accept("unknown_key_stripped", "zod .strip(): an unknown key is dropped, not refused", { type: "x", requestId: "r", nope: 1 });
accept("session_on_non_shell", "the refinement is keyed on the `shell.` prefix only", { type: "shellish.output", requestId: "r", sessionId: "s-1" });
accept("cols_at_max", "1000 is inclusive", { type: "x", requestId: "r", cols: 1000, rows: 1000 });
accept("seq_zero", "0 is a valid chunk index", { type: "x", requestId: "r", seq: 0 });

/* ---- base64, the text-transport fallback ---- */
const b64Encode = [
  new Uint8Array(0), bytes(0), bytes(0, 1, 250, 255), bytes(97), bytes(97, 98), bytes(97, 98, 99),
  allBytes,
].map((u8) => ({ bytesHex: hex(u8), b64: base64Encode(u8) }));

const b64DecodeOk = ["", "AAH6/w==", "YQ==", "YWI=", "YWJj", "AB=="].map((v) => {
  const out = base64Decode(v);
  if (out === null) throw new Error(`base64Decode rejected ${v}`);
  return { value: v, bytesHex: hex(out) };
});
const b64DecodeReject = ["not base64!", "AQI", "YQ", "YQ=", "AAH6/", "A", "=", "====", "YQ==extra", "YQ=A", "a b", "YQ\n"]
  .map((v) => {
    if (base64Decode(v) !== null) throw new Error(`base64Decode accepted ${v}`);
    return v;
  });

/* ---- the BinaryEnvelope text frame ---- */
const envelopes = frameCases.slice(0, 5).map((c) => ({
  name: c.name,
  json: JSON.stringify(toBinaryEnvelope(c.header, c.payload)),
  payloadHex: hex(c.payload),
}));

/* ---- text frames: encodeFrame over real commands and events ---- */
const textCases = [
  { name: "session_input", value: { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" }, kind: "command" },
  { name: "client_hello", value: { type: "client.hello", userId: "u-1", name: "U" }, kind: "command" },
  { name: "client_hello_versioned", value: { type: "client.hello", userId: "u-1", name: "U", token: "sekrit", protocolVersion: "0.1.0" }, kind: "command" },
  { name: "session_list", value: { type: "session.list" }, kind: "command" },
  { name: "daemon_info", value: { type: "daemon.info" }, kind: "command" },
  { name: "session_event", value: { type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text: "hi" } } }, kind: "event" },
  { name: "protocol_mismatch", value: { type: "daemon.protocol.mismatch", daemonVersion: "0.1.0", clientVersion: "0.2.0", reason: "r", hint: "h" }, kind: "event" },
];
const textFrames = textCases.map((c) => {
  const json = encodeFrame(c.value);
  const back = c.kind === "command" ? decodeClientFrame(json) : decodeDaemonFrame(json);
  if (back === null) throw new Error(`${c.name}: TS refused its own encoding`);
  return { name: c.name, kind: c.kind, json };
});
const textRejects = {
  commands: ["{garbage", "", '{"type":"nope"}', "[]", "null", '{"type":"session.input","sessionId":"s"}'],
  events: ["{garbage", "", '{"type":"session.event","sessionId":"s"}'],
};
for (const raw of textRejects.commands) if (decodeClientFrame(raw) !== null) throw new Error(`TS accepted command ${raw}`);
for (const raw of textRejects.events) if (decodeDaemonFrame(raw) !== null) throw new Error(`TS accepted event ${raw}`);

process.stdout.write(JSON.stringify({
  note: "Generated by emit-ts-vectors.mjs against the real @cadre/transport build. Do not hand-edit.",
  magicHex: hex(BINARY_FRAME_MAGIC),
  prefixBytes: BINARY_FRAME_PREFIX_BYTES,
  maxHeaderBytes: MAX_HEADER_BYTES,
  frames, rejects, accepts,
  base64: { encode: b64Encode, decodeOk: b64DecodeOk, decodeReject: b64DecodeReject },
  envelopes, textFrames, textRejects,
}, null, 2) + "\n");
