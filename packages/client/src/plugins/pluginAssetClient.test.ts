import { describe, expect, it } from "vitest";
import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg, MachinePluginsAssetReadCmdMsg } from "@cadre/protocol";
import { PLUGIN_ASSET_CHUNK, PLUGIN_ASSET_MAX_BYTES } from "@cadre/protocol";
import type { Engine, EngineBinaryFrame, EngineStatus } from "../engine/engine.js";
import {
  PLUGIN_ASSET_DISCONNECTED_MESSAGE,
  PLUGIN_ASSET_FOREIGN_MACHINE_MESSAGE,
  PLUGIN_ASSET_INCOMPLETE_MESSAGE,
  PLUGIN_ASSET_NO_BINARY_MESSAGE,
  PLUGIN_ASSET_NOT_SENT_MESSAGE,
  PLUGIN_ASSET_TOO_LARGE_MESSAGE,
  createEnginePluginAssetSource,
} from "./pluginAssetClient.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The smallest `Engine` this suite needs: `send` records the command, the two subscriptions hand
 * back emitters, and the listener counts prove a settled read left nothing behind.
 */
function fakeEngine({ binary = true, sends = true }: { binary?: boolean; sends?: boolean } = {}) {
  const events = new Set<(event: DaemonEventMsg) => void>();
  const binaries = new Set<(frame: EngineBinaryFrame) => void>();
  const statuses = new Set<(status: EngineStatus) => void>();
  const sent: ClientCommandMsg[] = [];
  const engine: Engine = {
    async connect() {},
    async connectWith() {},
    async disconnect() {},
    send(command) {
      sent.push(command);
      return sends;
    },
    onEvent(handler) {
      events.add(handler);
      return () => events.delete(handler);
    },
    sendBinary() {
      return false;
    },
    onBinary(handler) {
      binaries.add(handler);
      return () => binaries.delete(handler);
    },
    canReceiveBinary() {
      return binary;
    },
    status() {
      return "connected";
    },
    onStatusChange(handler) {
      statuses.add(handler);
      return () => statuses.delete(handler);
    },
    transportInfo() {
      return undefined;
    },
  };
  return {
    engine,
    sent,
    reads: () => sent.filter((c) => c.type === "machine.plugins.asset.read") as MachinePluginsAssetReadCmdMsg[],
    emitEvent(event: DaemonEventMsg) {
      for (const handler of [...events]) handler(event);
    },
    emitBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array) {
      for (const handler of [...binaries]) handler({ header, payload });
    },
    setStatus(status: EngineStatus) {
      for (const handler of [...statuses]) handler(status);
    },
    eventListeners: () => events.size,
    binaryListeners: () => binaries.size,
    statusListeners: () => statuses.size,
  };
}

function chunk(requestId: string, seq: number, final: boolean, machineId = "m"): BinaryFrameHeaderMsg {
  return { type: PLUGIN_ASSET_CHUNK, requestId, machineId, seq, final, contentType: "text/html" };
}

function refusal(requestId: string, message: string): DaemonEventMsg {
  return { type: "session.event", sessionId: "vcs", seq: -1, ts: "t", requestId, event: { kind: "error", data: { message } } };
}

describe("createEnginePluginAssetSource", () => {
  it("sends machine.plugins.asset.read with a fresh requestId and reassembles the chunks in seq order", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    const pending = source.read("m", "p", "frame/p.editor.html");
    const sent = fake.reads()[0]!;
    expect(sent).toMatchObject({ type: "machine.plugins.asset.read", machineId: "m", pluginId: "p", path: "frame/p.editor.html" });
    expect(sent.requestId).toMatch(UUID);
    // Out of order on purpose: `final` lands first and the read must still wait for seq 0.
    fake.emitBinary(chunk(sent.requestId, 1, true), new Uint8Array([3, 4]));
    fake.emitBinary(chunk(sent.requestId, 0, false), new Uint8Array([1, 2]));
    expect(await pending).toEqual(new Uint8Array([1, 2, 3, 4]));
    // A second read is a second request id.
    const again = source.read("m", "p", "frame/p.editor.html");
    const second = fake.reads()[1]!;
    expect(second.requestId).not.toBe(sent.requestId);
    fake.emitBinary(chunk(second.requestId, 0, true), new Uint8Array([9]));
    expect(await again).toEqual(new Uint8Array([9]));
  });

  it("accepts the empty file as one final frame with no payload", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    const pending = source.read("m", "p", "icon.svg");
    fake.emitBinary(chunk(fake.reads()[0]!.requestId, 0, true), new Uint8Array(0));
    expect(await pending).toEqual(new Uint8Array(0));
  });

  it("ignores frames for another request or another type", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    const pending = source.read("m", "p", "icon.svg");
    const { requestId } = fake.reads()[0]!;
    fake.emitBinary(chunk("someone-else", 0, true), new Uint8Array([7]));
    fake.emitBinary({ type: "fs.readFile.chunk", requestId, machineId: "m", seq: 0, final: true }, new Uint8Array([6]));
    fake.emitBinary(chunk(requestId, 0, true), new Uint8Array([1]));
    expect(await pending).toEqual(new Uint8Array([1]));
  });

  it("fails, naming the machine, on a chunk for its request stamped with another machine", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    const pending = source.read("m", "p", "icon.svg");
    const { requestId } = fake.reads()[0]!;
    fake.emitBinary(chunk(requestId, 0, true, "other-machine"), new Uint8Array([8]));
    await expect(pending).rejects.toThrow(PLUGIN_ASSET_FOREIGN_MACHINE_MESSAGE);
    await expect(pending).rejects.toThrow("other-machine");
    // Nothing that arrives afterwards is stored or resolves anything.
    fake.emitBinary(chunk(requestId, 0, true), new Uint8Array([1]));
    expect(fake.binaryListeners()).toBe(0);
  });

  it("fails as soon as the connection leaves `connected`, and lets the status listener go", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    const pending = source.read("m", "p", "icon.svg");
    expect(fake.statusListeners()).toBe(1);
    fake.emitBinary(chunk(fake.reads()[0]!.requestId, 0, false), new Uint8Array([1]));
    fake.setStatus("disconnected");
    await expect(pending).rejects.toThrow(PLUGIN_ASSET_DISCONNECTED_MESSAGE);
    expect(fake.statusListeners()).toBe(0);
    expect(fake.eventListeners()).toBe(0);
    expect(fake.binaryListeners()).toBe(0);
    // A re-dial mid-read is a loss too: the connection the command went out on is gone.
    const redialed = source.read("m", "p", "icon.svg");
    fake.setStatus("connecting");
    await expect(redialed).rejects.toThrow(PLUGIN_ASSET_DISCONNECTED_MESSAGE);
  });

  it("rejects on the out-of-band error event for its requestId, with the daemon's message", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    const pending = source.read("m", "p", "icon.svg");
    const { requestId } = fake.reads()[0]!;
    // Another request's refusal is not this read's.
    fake.emitEvent(refusal("other", "not mine"));
    fake.emitEvent(refusal(requestId, "nope"));
    await expect(pending).rejects.toThrow("nope");
  });

  it("rejects on timeout", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 20 });
    await expect(source.read("m", "p", "icon.svg")).rejects.toThrow(/timed out/);
  });

  it("rejects as incomplete, not timed out, when final arrived but a gap below it never filled", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 20 });
    const pending = source.read("m", "p", "icon.svg");
    const { requestId } = fake.reads()[0]!;
    fake.emitBinary(chunk(requestId, 0, false), new Uint8Array([1]));
    fake.emitBinary(chunk(requestId, 2, true), new Uint8Array([3]));
    // The gap is not a tear yet: seq 1 may still be behind the frame that overtook it.
    await expect(pending).rejects.toThrow(PLUGIN_ASSET_INCOMPLETE_MESSAGE);
    await expect(pending).rejects.toThrow("p/icon.svg");
  });

  it("rejects a second final at once, whatever seq it carries", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    const pending = source.read("m", "p", "icon.svg");
    const { requestId } = fake.reads()[0]!;
    fake.emitBinary(chunk(requestId, 2, true), new Uint8Array([3]));
    fake.emitBinary(chunk(requestId, 1, true), new Uint8Array([2]));
    await expect(pending).rejects.toThrow(PLUGIN_ASSET_INCOMPLETE_MESSAGE);
  });

  it("rejects as incomplete on a repeated seq, or one past the index final named", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    const repeated = source.read("m", "p", "icon.svg");
    const first = fake.reads()[0]!.requestId;
    fake.emitBinary(chunk(first, 0, false), new Uint8Array([1]));
    fake.emitBinary(chunk(first, 0, false), new Uint8Array([1]));
    await expect(repeated).rejects.toThrow(PLUGIN_ASSET_INCOMPLETE_MESSAGE);

    const overrun = source.read("m", "p", "icon.svg");
    const second = fake.reads()[1]!.requestId;
    fake.emitBinary(chunk(second, 1, true), new Uint8Array([2]));
    fake.emitBinary(chunk(second, 2, false), new Uint8Array([3]));
    await expect(overrun).rejects.toThrow(PLUGIN_ASSET_INCOMPLETE_MESSAGE);
  });

  it("refuses up front when the transport cannot deliver binary frames", async () => {
    const fake = fakeEngine({ binary: false });
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    await expect(source.read("m", "p", "icon.svg")).rejects.toThrow(PLUGIN_ASSET_NO_BINARY_MESSAGE);
    expect(fake.sent).toHaveLength(0);
  });

  it("rejects immediately when the command did not leave", async () => {
    const fake = fakeEngine({ sends: false });
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    await expect(source.read("m", "p", "icon.svg")).rejects.toThrow(PLUGIN_ASSET_NOT_SENT_MESSAGE);
    expect(fake.eventListeners()).toBe(0);
    expect(fake.binaryListeners()).toBe(0);
  });

  it("caps the total at PLUGIN_ASSET_MAX_BYTES", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 1000 });
    const pending = source.read("m", "p", "frame/p.editor.html");
    const { requestId } = fake.reads()[0]!;
    // Two frames whose lengths sum to one byte past the ceiling; the second is the overrun. The
    // payloads are allocated but never copied, so the test stays cheap.
    fake.emitBinary(chunk(requestId, 0, false), new Uint8Array(PLUGIN_ASSET_MAX_BYTES));
    fake.emitBinary(chunk(requestId, 1, true), new Uint8Array(1));
    await expect(pending).rejects.toThrow(PLUGIN_ASSET_TOO_LARGE_MESSAGE);
  });

  it("unsubscribes both listeners once the read settles, either way", async () => {
    const fake = fakeEngine();
    const source = createEnginePluginAssetSource(fake.engine, { timeoutMs: 20 });

    const ok = source.read("m", "p", "icon.svg");
    expect(fake.eventListeners()).toBe(1);
    expect(fake.binaryListeners()).toBe(1);
    expect(fake.statusListeners()).toBe(1);
    fake.emitBinary(chunk(fake.reads()[0]!.requestId, 0, true), new Uint8Array([1]));
    await ok;
    expect(fake.eventListeners()).toBe(0);
    expect(fake.binaryListeners()).toBe(0);
    expect(fake.statusListeners()).toBe(0);

    const refused = source.read("m", "p", "icon.svg");
    fake.emitEvent(refusal(fake.reads()[1]!.requestId, "nope"));
    await expect(refused).rejects.toThrow("nope");
    expect(fake.eventListeners()).toBe(0);
    expect(fake.binaryListeners()).toBe(0);

    await expect(source.read("m", "p", "icon.svg")).rejects.toThrow(/timed out/);
    expect(fake.eventListeners()).toBe(0);
    expect(fake.binaryListeners()).toBe(0);
  });
});
