/**
 * Drives the **real** `@cadre/transport` `TransportClient` against a running Rust
 * `TransportServer`, over a real loopback socket.
 *
 * The vector corpus proves the two codecs agree on bytes. This proves the two *transports* agree on
 * a conversation: the version-gated hello, a text command, a broadcast event, a raw binary frame
 * and its echo, and a close. It is the only check in the crate where neither end is a
 * reimplementation of the other.
 *
 *   node ts-client-e2e.mjs <repo-with-node_modules> <port>
 *
 * Exits 0 on success, 1 with a message on the first disagreement.
 */
import { pathToFileURL } from "node:url";
import path from "node:path";

const repo = process.argv[2];
const port = Number(process.argv[3]);
if (!repo || !Number.isInteger(port)) {
  console.error("usage: ts-client-e2e.mjs <repo-with-node_modules> <port>");
  process.exit(2);
}
const dist = pathToFileURL(path.join(repo, "packages/transport/dist/index.js")).href;
const { TransportClient } = await import(dist);

const failures = [];
const check = (ok, what) => { if (ok) console.log(`ok   ${what}`); else { failures.push(what); console.error(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms, what) {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const client = new TransportClient(`ws://127.0.0.1:${port}`);
const events = [];
const binaries = [];
const closes = [];
client.onEvent((e) => events.push(e));
client.onBinary((f) => binaries.push(f));
client.onClose((info) => closes.push(info));

await client.connect();
check(true, "the TypeScript client completed the handshake with the Rust server");

// The handshake hello, with a version the Rust server must accept.
client.send({ type: "client.hello", userId: "u-1", name: "TS", protocolVersion: "0.1.0" });
// A text command the Rust host records and echoes back as an event.
client.send({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" });

await waitFor(() => events.length >= 1, 5000, "the Rust server's event");
const event = events[0];
check(event.type === "session.event" && event.sessionId === "s-1", "a Rust-encoded daemon event decoded by the TypeScript client");
check(event.event?.data?.text === "hi", `the event carried the command's text (got ${JSON.stringify(event.event?.data)})`);

// A raw binary frame, echoed back with `.echo` appended.
const payload = Uint8Array.from({ length: 8192 }, (_, i) => (i * 31) % 256);
const header = { type: "fs.readFile.chunk", requestId: "r-1", seq: 0, final: true };
check(client.sendBinary(header, payload) === true, "sendBinary reported the frame queued");

await waitFor(() => binaries.length >= 1, 10_000, "the binary echo");
const echo = binaries[0];
check(echo.header.type === "fs.readFile.chunk.echo", `the echo header survived (${echo.header.type})`);
check(echo.header.requestId === "r-1", "the echo kept requestId");
check(echo.payload.byteLength === payload.byteLength, `the echo payload is ${payload.byteLength} bytes`);
check(Buffer.from(echo.payload).equals(Buffer.from(payload)), "the echo payload is byte-identical");

// A refusal: a second hello declaring an incompatible minor must be refused with 4426, and the
// TypeScript client must see it as a refusal rather than a network failure.
client.send({ type: "client.hello", userId: "u-1", name: "TS", protocolVersion: "0.2.0" });
await waitFor(() => client.protocolMismatch !== undefined, 5000, "the protocol refusal");
const mismatch = client.protocolMismatch;
check(mismatch.daemonVersion === "0.1.0", `the refusal named the daemon version (${mismatch.daemonVersion})`);
check(mismatch.clientVersion === "0.2.0", `the refusal named the client version (${mismatch.clientVersion})`);
check(mismatch.hint.includes("cadre daemon restart"), "the refusal carried the remedy");

await waitFor(() => closes.length >= 1, 5000, "the close notification");
check(closes[0].code === 4426, `the close code was 4426, not a network failure (got ${closes[0].code})`);

await client.close();

if (failures.length > 0) {
  console.error(`\n${failures.length} checks failed`);
  process.exit(1);
}
console.log("\nall end-to-end checks passed");
