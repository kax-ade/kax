/**
 * Feeds Rust-encoded frames to the **real** TypeScript decoder.
 *
 * The direction that matters for the key-order difference: a Rust daemon serializes
 * `BinaryFrameHeader` in declaration (alphabetical) order, and a TypeScript client has to parse it
 * with `BinaryFrameHeader.safeParse` and get the same object back. Asserting inside Rust that "JSON
 * key order does not matter" is a claim about JSON, not about zod.
 *
 *   cargo run -p cadre-transport --bin emit-rust-frames > /tmp/rust-frames.json
 *   node crates/cadre-transport/tests/vectors/check-rust-frames.mjs <repo> /tmp/rust-frames.json
 *
 * Exits non-zero on the first disagreement, and prints one line per frame otherwise.
 */
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import path from "node:path";

const repo = process.argv[2];
const input = process.argv[3];
if (!repo || !input) {
  console.error("usage: check-rust-frames.mjs <repo-with-node_modules> <rust-frames.json>");
  process.exit(2);
}
const dist = pathToFileURL(path.join(repo, "packages/transport/dist/index.js")).href;
const { decodeBinaryFrame, fromBinaryEnvelope, BinaryFrameHeader } = await import(dist);
// `BinaryFrameHeader` is exported as the zod schema; `decodeBinaryFrame` uses it internally.
void BinaryFrameHeader;

const { frames } = JSON.parse(readFileSync(input, "utf8"));
let failures = 0;

for (const c of frames) {
  const bytes = Buffer.from(c.frameHex, "hex");
  const decoded = decodeBinaryFrame(new Uint8Array(bytes));
  if (decoded === null) {
    console.error(`FAIL ${c.name}: the TypeScript decoder refused a Rust-encoded frame`);
    failures += 1;
    continue;
  }
  const wantHeader = JSON.stringify(sorted(c.header));
  const gotHeader = JSON.stringify(sorted(decoded.header));
  if (wantHeader !== gotHeader) {
    console.error(`FAIL ${c.name}: header mismatch\n  rust: ${wantHeader}\n  ts:   ${gotHeader}`);
    failures += 1;
    continue;
  }
  const gotPayload = Buffer.from(decoded.payload).toString("hex");
  if (gotPayload !== c.payloadHex) {
    console.error(`FAIL ${c.name}: payload mismatch (${gotPayload.length / 2} vs ${c.payloadHex.length / 2} bytes)`);
    failures += 1;
    continue;
  }
  // And the text-transport envelope the Rust produced, through the TypeScript's own unwrapper.
  const envelope = JSON.parse(c.envelopeJson);
  const unwrapped = fromBinaryEnvelope(envelope);
  if (unwrapped === null || Buffer.from(unwrapped.payload).toString("hex") !== c.payloadHex) {
    console.error(`FAIL ${c.name}: the TypeScript could not unwrap the Rust BinaryEnvelope`);
    failures += 1;
    continue;
  }
  console.log(`ok   ${c.name}  (${bytes.length} bytes, header keys ${Object.keys(decoded.header).join(",")})`);
}

/** Key order is exactly what differs, so compare as sorted-key objects. */
function sorted(object) {
  return Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));
}

if (failures > 0) {
  console.error(`\n${failures} of ${frames.length} frames failed`);
  process.exit(1);
}
console.log(`\nall ${frames.length} Rust-encoded frames accepted by the TypeScript decoder`);
