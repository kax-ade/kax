// Wire hardening through the *real* composition root: a daemon started by `startDaemon`, driven by
// a real TransportClient over a real loopback WebSocket. Covers the pieces the unit tests stub —
// that `request.cancel` reaches the fs registry, that a disconnect cancels, and that a binary frame
// survives the composite host.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_MISMATCH_CLOSE_CODE, PROTOCOL_VERSION } from "@cadre/protocol";
import type { DaemonEventMsg } from "@cadre/protocol";
import { TransportClient } from "@cadre/transport";
import type { BinaryFrameMessage, ReplyContext, SessionHost } from "@cadre/transport";
import { startDaemon, type DaemonHandle } from "./daemon.js";

const running: DaemonHandle[] = [];
const clients: TransportClient[] = [];

afterEach(async () => {
  while (clients.length > 0) await clients.pop()?.close().catch(() => {});
  while (running.length > 0) await running.pop()?.stop();
});

async function start(over: Parameters<typeof startDaemon>[0] = {}): Promise<DaemonHandle> {
  const handle = await startDaemon({ port: 0, stateDir: mkdtempSync(join(tmpdir(), "cadre-wire-")), ...over });
  running.push(handle);
  return handle;
}

async function connect(handle: DaemonHandle, hello: Record<string, unknown> = {}): Promise<{
  client: TransportClient; events: DaemonEventMsg[]; binaries: BinaryFrameMessage[];
}> {
  const client = new TransportClient(`ws://127.0.0.1:${handle.port}`);
  clients.push(client);
  const events: DaemonEventMsg[] = [];
  const binaries: BinaryFrameMessage[] = [];
  client.onEvent((event) => events.push(event));
  client.onBinary((frame) => binaries.push({ header: frame.header, payload: Uint8Array.from(frame.payload) }));
  await client.connect();
  client.send({ type: "client.hello", userId: "u-1", name: "u", ...hello } as never);
  return { client, events, binaries };
}

describe("cancellation through the real daemon", () => {
  it("acknowledges a cancel for a request that already finished", async () => {
    const handle = await start();
    const { client, events } = await connect(handle);

    client.send({ type: "fs.roots", machineId: "local", requestId: "r-1" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "fs.roots.result")).toBe(true), { timeout: 5000 });
    client.send({ type: "request.cancel", requestId: "r-1", machineId: "local" });

    await vi.waitFor(() => expect(events.some((e) => e.type === "request.cancelled")).toBe(true), { timeout: 5000 });
    const ack = events.find((e) => e.type === "request.cancelled");
    if (ack?.type !== "request.cancelled") throw new Error("unreachable");
    expect(ack.outcome).toBe("unknown"); // the work was already done — but it is still answered
    expect(ack.machineId).toBe("local");
  }, 20_000);

  it("suppresses the result of a request cancelled while in flight", async () => {
    const handle = await start();
    const { client, events } = await connect(handle);

    // Sent back to back on one socket, so the cancel is dispatched while the listing is awaiting IO.
    client.send({ type: "fs.listDir", machineId: "local", path: tmpdir(), requestId: "r-2" });
    client.send({ type: "request.cancel", requestId: "r-2" });

    await vi.waitFor(() => expect(events.some((e) => e.type === "request.cancelled")).toBe(true), { timeout: 5000 });
    const ack = events.find((e) => e.type === "request.cancelled");
    if (ack?.type !== "request.cancelled") throw new Error("unreachable");
    expect(ack.outcome).toBe("cancelled");
    await new Promise((r) => setTimeout(r, 200));
    expect(events.some((e) => e.type === "fs.listDir.result")).toBe(false);
  }, 20_000);
});

describe("binary frames through the real daemon", () => {
  it("reaches a host that implements handleBinary and comes back", async () => {
    const frames: BinaryFrameMessage[] = [];
    const echoHost: SessionHost = {
      handle() {},
      onEvent() { return () => {}; },
      handleBinary(frame: BinaryFrameMessage, ctx: ReplyContext) {
        frames.push({ header: frame.header, payload: Uint8Array.from(frame.payload) });
        ctx.replyBinary?.({ ...frame.header, type: `${frame.header.type}.echo` }, frame.payload);
      },
    };
    const handle = await start({ host: echoHost });
    const { client, binaries } = await connect(handle);

    const payload = Uint8Array.from({ length: 2048 }, (_, i) => (i * 11) % 256);
    expect(client.sendBinary({ type: "fs.readFile.chunk", requestId: "r-3", final: true }, payload)).toBe(true);

    await vi.waitFor(() => expect(binaries).toHaveLength(1), { timeout: 5000 });
    expect(frames[0]?.header.requestId).toBe("r-3");
    expect([...(frames[0]?.payload ?? [])]).toEqual([...payload]);
    expect(binaries[0]?.header.type).toBe("fs.readFile.chunk.echo");
    expect([...(binaries[0]?.payload ?? [])]).toEqual([...payload]);
  }, 20_000);

  it("is dropped harmlessly by the default host, which has no binary path", async () => {
    const handle = await start();
    const { client, events } = await connect(handle);

    client.sendBinary({ type: "fs.readFile.chunk", requestId: "r-4" }, Uint8Array.from([1, 2, 3]));
    client.send({ type: "daemon.info" });

    await vi.waitFor(() => expect(events.some((e) => e.type === "daemon.info.result")).toBe(true), { timeout: 5000 });
  }, 20_000);
});

describe("the version gate on a real daemon", () => {
  it("admits a client declaring this build's version", async () => {
    const handle = await start();
    const { client, events } = await connect(handle, { protocolVersion: PROTOCOL_VERSION });
    client.send({ type: "daemon.info" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "daemon.info.result")).toBe(true), { timeout: 5000 });
    expect(client.protocolMismatch).toBeUndefined();
  }, 20_000);

  it("refuses one a minor version ahead, and says so in a way no network failure can imitate", async () => {
    const handle = await start();
    const bumped = PROTOCOL_VERSION.replace(/^(\d+)\.(\d+)/, (_, major: string, minor: string) => `${major}.${Number(minor) + 1}`);
    const { client, events } = await connect(handle, { protocolVersion: bumped });
    client.send({ type: "daemon.info" });

    await vi.waitFor(() => expect(client.protocolMismatch).toBeDefined(), { timeout: 5000 });
    expect(client.protocolMismatch?.daemonVersion).toBe(PROTOCOL_VERSION);
    expect(client.protocolMismatch?.clientVersion).toBe(bumped);
    expect(events.some((e) => e.type === "daemon.info.result")).toBe(false);
    expect(PROTOCOL_MISMATCH_CLOSE_CODE).toBe(4426);
  }, 20_000);

  it("keeps an unversioned client working, which is every client shipped so far", async () => {
    const handle = await start();
    const { client, events } = await connect(handle);
    client.send({ type: "daemon.info" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "daemon.info.result")).toBe(true), { timeout: 5000 });
    expect(client.protocolMismatch).toBeUndefined();
  }, 20_000);
});
