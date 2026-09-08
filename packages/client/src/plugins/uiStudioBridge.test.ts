/**
 * UI Studio's half of the bridge: the allowlist, the write classification, the two payload
 * carriers and the binary answer.
 *
 * Driven through a real {@link PluginBridgeSession}, as `assetStudioBridge.test.ts` is, because
 * what matters is what a *frame* gets: a refusal must not reach the runtime, a staged payload must
 * arrive at the runtime as the object it encoded, and the daemon's answer must come back as bytes.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UI_STUDIO_EDITOR_CONTRIBUTION,
  UI_STUDIO_HOST_SEND_AGENT,
  UI_STUDIO_METHODS,
  UI_STUDIO_PLUGIN_ID,
} from "@cadre/ui-studio-plugin/contract";
import {
  PLUGIN_BRIDGE_GENERIC_FAILURE,
  PluginBridgeSession,
  resetPluginBridgeMethods,
  type PluginBridgeBlobFrame,
  type PluginBridgeCallError,
  type PluginBridgeCallRequest,
  type PluginBridgeCallResult,
} from "../workbench/pluginBridge.js";
import {
  UI_STUDIO_ANSWER_TOO_LARGE,
  UI_STUDIO_PAYLOAD_TOO_LARGE,
  UI_STUDIO_WRITE_METHODS,
  encodeEnvelope,
  registerUiStudioBridge,
  resolvePayload,
} from "./uiStudioBridge.js";
import { UI_STUDIO_MAX_PAYLOAD_BYTES } from "@cadre/ui-studio-plugin/contract";
import uiStudioManifest from "../../../../plugins/ui-studio/manifest.json" with { type: "json" };
import { resetPluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "./hostRuntime.js";

const IDENTITY = {
  pluginId: UI_STUDIO_PLUGIN_ID,
  contributionId: UI_STUDIO_EDITOR_CONTRIBUTION,
  instanceId: "instance-1",
  machineId: "m-1",
  sessionId: "s-1",
};

/**
 * What the daemon enforces, read from where it enforces it: the generic Node router
 * (`crates/cadred/src/plugins/node_service.rs`) takes UI Studio's allowlist and write set from the
 * `methods[]` of its manifest's service contribution, so the manifest -- not a hand copy of a Rust
 * table -- is what the client's classification has to agree with.
 */
const SERVICE_METHODS: ReadonlyArray<{ name: string; access: string }> = uiStudioManifest.contributions
  .flatMap((contribution) => ("methods" in contribution ? contribution.methods ?? [] : []));
const DAEMON_WRITE_METHODS = SERVICE_METHODS.filter((method) => method.access === "write").map((method) => method.name);

afterEach(() => {
  resetPluginBridgeMethods();
  resetPluginHostRuntime();
  vi.restoreAllMocks();
});

function fakeRuntime(over: Partial<PluginHostRuntime> = {}): PluginHostRuntime {
  const runtime: PluginHostRuntime = {
    canWrite: () => true,
    call: async () => ({ ok: true, value: { ok: true, value: { projects: [] } } }),
    upload: async () => ({ ok: true }),
    download: async () => ({ filename: "x", mime: "application/octet-stream", bytes: new Uint8Array([1]) }),
    sendInput: () => true,
    ...over,
  };
  setPluginHostRuntime(runtime);
  return runtime;
}

let nonce = 0;

function request(method: string, params?: unknown): PluginBridgeCallRequest {
  return { type: "cadre-plugin-bridge.call", nonce: `n-${++nonce}`, ts: Date.now(), ...IDENTITY, method, ...(params === undefined ? {} : { params }) };
}

function blobFrame(blobId: string, chunk: Uint8Array, seq = 0, final = true): PluginBridgeBlobFrame {
  return { type: "cadre-plugin-bridge.blob", nonce: `b-${++nonce}`, ts: Date.now(), ...IDENTITY, blobId, seq, final, chunk: chunk.buffer as ArrayBuffer };
}

function decode(result: PluginBridgeCallResult): unknown {
  const payload = result.result as { bytes: ArrayBuffer; encoding: string };
  expect(payload.encoding).toBe("json");
  return JSON.parse(new TextDecoder().decode(payload.bytes));
}

describe("the contract", () => {
  it("classifies exactly the manifest's write endpoints as writes, and names every endpoint the manifest does", () => {
    // Eleven writes of twenty-seven, so an emptied manifest cannot pass this as a vacuous truth.
    expect(DAEMON_WRITE_METHODS).toHaveLength(11);
    expect([...UI_STUDIO_WRITE_METHODS].sort()).toEqual([...DAEMON_WRITE_METHODS].sort());
    expect([...UI_STUDIO_METHODS].sort()).toEqual(SERVICE_METHODS.map((method) => method.name).sort());
  });
});

describe("registerUiStudioBridge", () => {
  it("forwards an inline payload as the plugin.call params and answers with the envelope as bytes", async () => {
    const runtime = fakeRuntime({ call: vi.fn(async () => ({ ok: true, value: { ok: true, value: { scenes: [1] } } })) });
    registerUiStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const outcome = await session.handle(request("scene.list", { payload: { projectId: "p1" } }));
    expect(outcome?.type).toBe("cadre-plugin-bridge.result");
    expect(decode(outcome as PluginBridgeCallResult)).toEqual({ ok: true, value: { ok: true, value: { scenes: [1] } } });
    expect(runtime.call).toHaveBeenCalledWith(IDENTITY, "scene.list", { projectId: "p1" });
  });

  it("takes a staged payload by id and forwards the object it decodes to", async () => {
    const runtime = fakeRuntime({ call: vi.fn(async () => ({ ok: true, value: { ok: true, value: {} } })) });
    registerUiStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    // Large enough to need more than one 256 KiB chunk, as an export with two data URLs does.
    const big = { design: { elements: Array.from({ length: 16000 }, (_, index) => ({ id: `element-${index}` })) } };
    // Copied into this realm's `Uint8Array`: jsdom's encoder answers with Node's typed array, whose
    // buffer fails the bridge's `instanceof ArrayBuffer` check the way a foreign frame's would.
    const bytes = new Uint8Array(new TextEncoder().encode(JSON.stringify(big)));
    expect(bytes.byteLength).toBeGreaterThan(256 * 1024);
    let chunks = 0;
    for (let offset = 0, seq = 0; offset < bytes.byteLength; offset += 256 * 1024, seq += 1) {
      const chunk = bytes.slice(offset, Math.min(offset + 256 * 1024, bytes.byteLength));
      const ack = await session.handleBlob(blobFrame("blob-1", chunk, seq, offset + chunk.byteLength === bytes.byteLength));
      expect(ack?.type).toBe("cadre-plugin-bridge.blob.ack");
      chunks += 1;
    }
    expect(chunks).toBeGreaterThan(1);
    const outcome = await session.handle(request("design.save", { blobId: "blob-1" }));
    expect(outcome?.type).toBe("cadre-plugin-bridge.result");
    expect(runtime.call).toHaveBeenCalledWith(IDENTITY, "design.save", big);
    expect(session.stagedBytes).toBe(0);
  });

  it("carries an answer far above the inline bound as bytes that decode to the same envelope", async () => {
    // A rendered scene: one data URL of a few hundred KiB inside the upstream `RpcResult`.
    const envelope = { ok: true, value: { ok: true, value: { imageDataUrl: `data:image/png;base64,${"A".repeat(300 * 1024)}` } } };
    fakeRuntime({ call: vi.fn(async () => envelope) });
    registerUiStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const outcome = await session.handle(request("scene.preview", { payload: { projectId: "p1", scenePath: "res://ui/hud.tscn" } }));
    expect(outcome?.type).toBe("cadre-plugin-bridge.result");
    const payload = (outcome as PluginBridgeCallResult).result as { bytes: ArrayBuffer };
    expect(payload.bytes.byteLength).toBeGreaterThan(64 * 1024);
    expect(decode(outcome as PluginBridgeCallResult)).toEqual(envelope);
    // Moved, not copied: the host lists the buffer for transfer.
    expect((outcome as PluginBridgeCallResult).transfer).toEqual([payload.bytes]);
  });

  it("holds both carriers to the service frame's 8 MiB, above which the daemon could not carry them", () => {
    const oversize = new Uint8Array(UI_STUDIO_MAX_PAYLOAD_BYTES + 1).fill(0x20);
    expect(() => resolvePayload({ blobId: "b" }, { takeBlob: () => oversize })).toThrow(UI_STUDIO_PAYLOAD_TOO_LARGE);
    expect(() => encodeEnvelope({ ok: true, value: "x".repeat(UI_STUDIO_MAX_PAYLOAD_BYTES) })).toThrow(UI_STUDIO_ANSWER_TOO_LARGE);
    const fits = new Uint8Array(new TextEncoder().encode(JSON.stringify({ a: 1 })));
    expect(resolvePayload({ blobId: "b" }, { takeBlob: () => fits })).toEqual({ a: 1 });
  });

  it("refuses a call that names both carriers, or neither, without reaching the runtime", async () => {
    const runtime = fakeRuntime({ call: vi.fn(async () => ({ ok: true })) });
    registerUiStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (const params of [{}, { payload: {}, blobId: "x" }, { payload: "text" }, { blobId: "" }, "nope"]) {
      const outcome = await session.handle(request("status", params));
      expect(outcome?.type).toBe("cadre-plugin-bridge.error");
      expect((outcome as PluginBridgeCallError).message).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
    expect(runtime.call).not.toHaveBeenCalled();
  });

  it("refuses a blob id nothing was staged under", async () => {
    const runtime = fakeRuntime({ call: vi.fn(async () => ({ ok: true })) });
    registerUiStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const outcome = await session.handle(request("design.save", { blobId: "never-staged" }));
    expect(outcome?.type).toBe("cadre-plugin-bridge.error");
    expect(runtime.call).not.toHaveBeenCalled();
  });

  it("refuses every write endpoint for a viewer who cannot write, and lets reads through", async () => {
    const runtime = fakeRuntime({ call: vi.fn(async () => ({ ok: true, value: { ok: true, value: {} } })) });
    registerUiStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => false);
    for (const method of UI_STUDIO_METHODS) {
      const outcome = await session.handle(request(method, { payload: {} }));
      if (UI_STUDIO_WRITE_METHODS.has(method)) expect(outcome?.type, method).toBe("cadre-plugin-bridge.error");
      else expect(outcome?.type, method).toBe("cadre-plugin-bridge.result");
    }
    const sent = await session.handle(request(UI_STUDIO_HOST_SEND_AGENT, { text: "build the HUD" }));
    expect(sent?.type).toBe("cadre-plugin-bridge.error");
    expect(runtime.call).toHaveBeenCalledTimes(UI_STUDIO_METHODS.length - UI_STUDIO_WRITE_METHODS.size);
  });

  it("types the task into the session for host.sendAgent, and refuses an empty one", async () => {
    const runtime = fakeRuntime({ sendInput: vi.fn(() => true) });
    registerUiStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const outcome = await session.handle(request(UI_STUDIO_HOST_SEND_AGENT, { text: "Implement the HUD" }));
    expect((outcome as PluginBridgeCallResult).result).toEqual({ sent: true });
    expect(runtime.sendInput).toHaveBeenCalledWith(IDENTITY, "Implement the HUD", expect.any(AbortSignal));
    const empty = await session.handle(request(UI_STUDIO_HOST_SEND_AGENT, { text: "   " }));
    expect(empty?.type).toBe("cadre-plugin-bridge.error");
  });

  it("does not answer an endpoint the plugin does not have", async () => {
    const runtime = fakeRuntime({ call: vi.fn(async () => ({ ok: true })) });
    registerUiStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const outcome = await session.handle(request("readDownload", { payload: {} }));
    expect(outcome?.type).toBe("cadre-plugin-bridge.error");
    expect(runtime.call).not.toHaveBeenCalled();
  });

  it("unregisters everything on dispose", async () => {
    fakeRuntime();
    const dispose = registerUiStudioBridge();
    dispose();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const outcome = await session.handle(request("status", { payload: {} }));
    expect(outcome?.type).toBe("cadre-plugin-bridge.error");
  });
});
