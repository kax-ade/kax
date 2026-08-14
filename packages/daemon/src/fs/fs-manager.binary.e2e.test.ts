import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { TransportClient, TransportServer, type BinaryFrameMessage, type ReplyContext, type SessionHost } from "@cadre/transport";
import { FsAuthorizer } from "./authorizer.js";
import { FsManager, isFsCommand } from "./fs-manager.js";

/**
 * The filesystem path end to end over a real WebSocket, which is the only place the binary-frame
 * saving is observable: everything above measures encode/decode.
 *
 * §3.2 of the decisions doc measured 10 MiB at **12.8 ms** as a raw binary frame against 31.7 ms as
 * base64-in-JSON, on this machine, against the shipped framing rather than a spike. The timing
 * cases below read the same 10 MiB through `fs.readFile` and print what it cost, because a
 * wall-clock number is evidence, not a contract, and a CI box that is slower than this one is not
 * a regression.
 *
 * They **assert the framing instead of the clock** (issue #53). What the timing was ever standing
 * in for is "the content did not go out as base64 inside a JSON event", and that is directly
 * observable: base64 arrives as text on `onEvent`, raw bytes arrive on `onBinary` and weigh
 * exactly what the file weighs, with no 4/3 expansion. Asserting the frames says it exactly; a
 * `< 2000 ms` ceiling said it only by implication, and only on hardware nobody controls.
 */

/** The composition a daemon does: route the fs commands to the FsManager, ignore the rest. */
function fsHost(fs: FsManager): SessionHost {
  return {
    handle(command: ClientCommandMsg, ctx: ReplyContext): void {
      if (isFsCommand(command)) void fs.handle(command, ctx);
    },
    handleBinary(frame: BinaryFrameMessage, ctx: ReplyContext): void {
      fs.handleBinary(frame, ctx);
    },
    onEvent(): () => void { return () => {}; },
    onDisconnect(connectionId: string): void { fs.onDisconnect(connectionId); },
  };
}

let server: TransportServer | undefined;
let client: TransportClient | undefined;
let tmp: string | undefined;

afterEach(async () => {
  await client?.close();
  await server?.stop();
  if (tmp) await rm(tmp, { recursive: true, force: true });
  server = undefined; client = undefined; tmp = undefined;
});

async function connected(bytes: number, chunkBytes?: number): Promise<{
  path: string;
  client: TransportClient;
  frames: BinaryFrameMessage[];
  events: DaemonEventMsg[];
}> {
  tmp = await mkdtemp(join(tmpdir(), "cadre-fsbin-"));
  const path = join(tmp, "payload.bin");
  // Pseudo-random rather than zeroes: a byte-exactness claim over a buffer of one repeated value
  // is not much of a claim, and any compression anywhere on the path would flatter the timing.
  const payload = Buffer.allocUnsafe(bytes);
  for (let i = 0; i < bytes; i += 1) payload[i] = (i * 31 + (i >> 8)) & 0xff;
  await writeFile(path, payload);

  const fs = new FsManager({
    ...(chunkBytes === undefined ? {} : { chunkBytes }),
    authorizer: new FsAuthorizer({ roots: () => [{ id: "p1", kind: "project", path: tmp! }], roleFor: () => "owner" }),
  });
  server = new TransportServer(fsHost(fs));
  await server.start();
  client = new TransportClient(`ws://127.0.0.1:${server.port}`);
  await client.connect();
  client.send({ type: "client.hello", userId: "u-1", name: "u" });

  const frames: BinaryFrameMessage[] = [];
  const events: DaemonEventMsg[] = [];
  client.onBinary((frame) => frames.push({ header: frame.header, payload: Uint8Array.from(frame.payload) }));
  client.onEvent((event) => events.push(event));
  return { path, client, frames, events };
}

/** Resolve when the terminal `fs.readFile.result` has landed. */
function awaitResult(events: DaemonEventMsg[], timeoutMs = 30_000): Promise<DaemonEventMsg> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      const found = events.find((e) => e.type === "fs.readFile.result" || e.type === "fs.writeFile.result");
      if (found) { resolve(found); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error("timed out waiting for the fs result")); return; }
      setTimeout(tick, 2);
    };
    tick();
  });
}

describe("fs.readFile over a real WebSocket", () => {
  it("round-trips a multi-MiB payload byte-for-byte", async () => {
    const size = 4 * 1024 * 1024;
    const { path, client: c, frames, events } = await connected(size);
    c.send({ type: "fs.readFile", machineId: "m1", path, requestId: "r1" });
    const result = await awaitResult(events);

    expect(result).toMatchObject({ type: "fs.readFile.result", bytes: size });
    const assembled = Buffer.concat(
      [...frames].sort((a, b) => (a.header.seq ?? 0) - (b.header.seq ?? 0)).map((f) => Buffer.from(f.payload)),
    );
    expect(assembled.byteLength).toBe(size);
    const expected = Buffer.allocUnsafe(size);
    for (let i = 0; i < size; i += 1) expected[i] = (i * 31 + (i >> 8)) & 0xff;
    expect(assembled.equals(expected)).toBe(true);
    expect(frames.at(-1)?.header.final).toBe(true);
  }, 60_000);

  it("moves 10 MiB as one raw binary frame, not as base64 in a JSON event", async () => {
    const size = 10 * 1024 * 1024;
    // One frame, so the figure is comparable with §3.2's single-frame 12.8 ms.
    const { path, client: c, frames, events } = await connected(size, size);
    const started = performance.now();
    c.send({ type: "fs.readFile", machineId: "m1", path, requestId: "r1" });
    await awaitResult(events);
    const elapsed = performance.now() - started;

    expect(frames).toHaveLength(1);
    expect(frames[0]?.payload.byteLength).toBe(size);
    // The base64 path is what this test exists to rule out, so rule it out by looking: the text
    // channel carried the result event and nothing else. Base64-in-JSON would put 13.3 MiB of
    // payload through here (4/3 of the file), so the ceiling is three orders of magnitude below
    // the thing it excludes - a distinction no runner's load can blur.
    expect(JSON.stringify(events).length).toBeLessThan(1_000);
    console.log(`[fs.readFile] 10 MiB over a direct WebSocket: ${elapsed.toFixed(1)} ms ` +
      `(§3.2 measured the raw frame at 12.8 ms and base64-in-JSON at 31.7 ms; reported, not asserted)`);
  }, 60_000);

  it("keeps the same framing chunked at the default 1 MiB as it does in one frame", async () => {
    // Chunking is what makes the payload survive a transport with a message ceiling (SCTP refuses
    // a data-channel message over ~256 KiB). It would not be worth having if it undid the saving.
    const size = 10 * 1024 * 1024;
    const { path, client: c, frames, events } = await connected(size);
    const started = performance.now();
    c.send({ type: "fs.readFile", machineId: "m1", path, requestId: "r1" });
    await awaitResult(events);
    const elapsed = performance.now() - started;
    expect(frames).toHaveLength(10);
    // Chunking must not smuggle the payload back into the text channel either, and every byte has
    // to be accounted for across the ten frames rather than only the count of them.
    expect(frames.reduce((total, frame) => total + frame.payload.byteLength, 0)).toBe(size);
    expect(JSON.stringify(events).length).toBeLessThan(1_000);
    console.log(`[fs.readFile] 10 MiB over a direct WebSocket, ${frames.length} x 1 MiB frames: ` +
      `${elapsed.toFixed(1)} ms (reported, not asserted)`);
  }, 60_000);

  it("writes a multi-MiB payload back through the same framing", async () => {
    const size = 4 * 1024 * 1024;
    const { path, client: c, events } = await connected(size);
    const target = `${path}.written`;
    const payload = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) payload[i] = (i * 17) & 0xff;

    c.send({ type: "fs.writeFile", machineId: "m1", path: target, requestId: "w1", bytes: size });
    expect(c.sendBinary({ type: "fs.writeFile.chunk", requestId: "w1", machineId: "m1", seq: 0, final: true }, payload)).toBe(true);
    const result = await awaitResult(events);

    expect(result).toMatchObject({ type: "fs.writeFile.result", bytes: size });
    const { readFile } = await import("node:fs/promises");
    expect(Buffer.from(await readFile(target)).equals(Buffer.from(payload))).toBe(true);
  }, 60_000);
});
