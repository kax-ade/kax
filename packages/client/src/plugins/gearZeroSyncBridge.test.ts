import { afterEach, expect, it, vi } from "vitest";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeIdentity } from "../workbench/pluginBridge.js";
import { registerGearZeroSyncBridge } from "./gearZeroSyncBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "./hostRuntime.js";
import { saveStudioExport } from "../platform/studio-export.js";

vi.mock("../platform/studio-export.js", () => ({ saveStudioExport: vi.fn() }));

let dispose = () => {};
afterEach(() => { dispose(); resetPluginBridgeMethods(); resetPluginHostRuntime(); vi.clearAllMocks(); });

it("saves a complete authorized attachment through the native save path", async () => {
  const first = new Uint8Array(4 * 1024 * 1024).fill(7), last = new Uint8Array([8, 9]);
  const call = vi.fn(async (_identity: unknown, _method: string, params?: unknown) => ({ ok: true, value: { base64: Buffer.from((params as { offset: number }).offset === 0 ? first : last).toString("base64") } }));
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  vi.mocked(saveStudioExport).mockResolvedValue({ saved: true, confirmed: true });
  dispose = registerGearZeroSyncBridge({ isLocal: () => true });
  const identity = { pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor", instanceId: "attachment", machineId: "local", contextId: "local" };
  const session = new PluginBridgeSession(identity, () => true);
  const params = { requestId: "help_1", attachmentId: "image_1", fileName: "basket.webp", sizeBytes: first.length + last.length, accountId: "helper", environment: "https://zero-staging.alayalab.ai" };
  const reply = await session.handle({ type: "cadre-plugin-bridge.call", ...identity, nonce: "save", ts: Date.now(), method: "help.attachment.save", params });
  expect(reply?.type).toBe("cadre-plugin-bridge.result");
  expect(call.mock.calls.map(([, method, values]) => [method, (values as { offset: number }).offset])).toEqual([["help.attachment", 0], ["help.attachment", first.length]]);
  expect(call).toHaveBeenCalledWith(identity, "help.attachment", expect.objectContaining({ requestId: "help_1", attachmentId: "image_1", accountId: "helper", environment: params.environment }));
  const [name, mime, bytes] = vi.mocked(saveStudioExport).mock.calls[0]!;
  expect([name, mime]).toEqual(["basket.webp", "application/octet-stream"]);
  expect(Buffer.from(bytes).equals(Buffer.concat([Buffer.from(first), Buffer.from(last)]))).toBe(true);
  session.dispose();
});

it.each(["refused", "closed", "logout", "cancelled", "oversized", "short", "invalid-name", "transport-error"])("does not claim a saved attachment when %s", async issue => {
  let resolve!: (value: unknown) => void;
  const pending = new Promise(value => { resolve = value; });
  const call = vi.fn(async (_identity: unknown, method: string) => {
    if (issue === "transport-error") throw new Error("private-provider-token");
    return method === "auth.logout" ? { ok: true, value: {} } : pending;
  });
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  vi.mocked(saveStudioExport).mockResolvedValue({ saved: false, confirmed: false });
  dispose = registerGearZeroSyncBridge({ isLocal: () => true });
  const identity = { pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor", instanceId: "attachment", machineId: "local", contextId: "local" };
  const session = new PluginBridgeSession(identity, () => true);
  const request = { type: "cadre-plugin-bridge.call" as const, ...identity, nonce: "save", ts: Date.now(), method: "help.attachment.save", params: { requestId: "help_1", attachmentId: "image_1", fileName: issue === "invalid-name" ? "file.exe" : "basket.webp", sizeBytes: issue === "short" ? 3 : 2, environment: "staging" } };
  const result = session.handle(request);
  await Promise.resolve();
  expect(call).toHaveBeenCalledTimes(issue === "invalid-name" ? 0 : 1);
  if (issue === "closed") session.dispose();
  if (issue === "logout") await session.handle({ ...request, nonce: "logout", method: "auth.logout" });
  resolve(issue === "refused" ? { ok: false, error: { code: "room_assistance_revoked", message: "revoked" } }
    : { ok: true, value: { base64: Buffer.from(issue === "oversized" ? new Uint8Array(4 * 1024 * 1024 + 1) : new Uint8Array([1, 2])).toString("base64") } });
  const reply = await result;
  expect(saveStudioExport).toHaveBeenCalledTimes(issue === "cancelled" ? 1 : 0);
  if (issue === "cancelled" || issue === "refused") {
    expect(reply?.type).toBe("cadre-plugin-bridge.result");
    if (reply?.type === "cadre-plugin-bridge.result") {
      const envelope = JSON.parse(new TextDecoder().decode((reply.result as { bytes: ArrayBuffer }).bytes));
      expect(issue === "cancelled" ? envelope.value.saved : envelope.ok).toBe(false);
    }
  }
  if (["short", "invalid-name", "oversized", "transport-error"].includes(issue)) {
    expect(reply?.type).toBe("cadre-plugin-bridge.result");
    if (reply?.type === "cadre-plugin-bridge.result") {
      const envelope = JSON.parse(new TextDecoder().decode((reply.result as { bytes: ArrayBuffer }).bytes));
      expect(envelope.ok).toBe(false);
      expect(envelope.error.code).toBe("HELP_ATTACHMENT_SAVE");
      expect(envelope.error.message).not.toContain("private-provider-token");
    }
  }
  if (issue === "cancelled") {
    await session.handle({ ...request, nonce: "retry" });
    expect(saveStudioExport).toHaveBeenCalledTimes(2);
  }
  session.dispose();
});

it("carries a complete large source manifest through the bounded binary channel", async () => {
  const files = Array.from({ length: 1000 }, (_, i) => ({ path: `artifacts/猫咪/${"a".repeat(80)}/${i}.png`, size: 1024, sha256: "a".repeat(64) }));
  const envelope = { ok: true, value: { files } };
  expect(new TextEncoder().encode(JSON.stringify(envelope)).byteLength).toBeGreaterThan(64 * 1024);
  setPluginHostRuntime({ canWrite: () => true, call: async () => envelope, upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  dispose = registerGearZeroSyncBridge({ isLocal: () => true });
  const identity: PluginBridgeIdentity = { pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.editor",
    instanceId: "large-project", machineId: "local-machine", workspacePath: "/games/test", contextId: "local" };
  const session = new PluginBridgeSession(identity, () => true);
  const reply = await session.handle({ type: "cadre-plugin-bridge.call", nonce: "large-manifest", ts: Date.now(),
    ...identity, method: "project.inspect", params: { project: "." } });
  expect(reply?.type).toBe("cadre-plugin-bridge.result");
  if (reply?.type !== "cadre-plugin-bridge.result") throw new Error("manifest refused");
  const result = reply.result as { encoding: string; bytes: ArrayBuffer };
  expect(result.encoding).toBe("json");
  expect(reply.transfer).toEqual([result.bytes]);
  expect(JSON.parse(new TextDecoder().decode(result.bytes))).toEqual(envelope);
  session.dispose();
});

it("forwards project scope and refuses an app frame without a machine", async () => {
  const call = vi.fn(async () => ({ ok: true }));
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  dispose = registerGearZeroSyncBridge({ isLocal: () => true });
  const identity: PluginBridgeIdentity = { pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.editor",
    instanceId: "sync-tab", machineId: "local-machine", workspacePath: "/games/test", contextId: "local" };
  const request = (scope: PluginBridgeIdentity) => ({ type: "cadre-plugin-bridge.call" as const,
    nonce: "sync-request", ts: Date.now(), ...scope, method: "status", params: {} });
  const project = new PluginBridgeSession(identity, () => true);
  expect((await project.handle(request(identity)))?.type).toBe("cadre-plugin-bridge.result");
  expect(call).toHaveBeenCalledWith(identity, "status", {});
  const names = { ...request(identity), nonce: "localize-request", method: "presentation.localize", params: { title: "鱼塘小馆" } };
  expect((await project.handle(names))?.type).toBe("cadre-plugin-bridge.error");
  call.mockClear();
  const appIdentity = { ...identity, machineId: undefined, workspacePath: undefined, contextId: undefined };
  const app = new PluginBridgeSession(appIdentity, () => true);
  expect((await app.handle(request(appIdentity)))?.type).toBe("cadre-plugin-bridge.error");
  expect(call).not.toHaveBeenCalled();
  project.dispose(); app.dispose();
});

it("opens ready, reviewable or previously imported daemon-mapped assistance projects from its machine frame", async () => {
  const openHelpProject = vi.fn(async () => {});
  let ready = false;
  let phase: string | undefined;
  let head: string | undefined;
  const call = vi.fn(async () => ({ ok: true, value: { path: "/games/fix", state: { phase: phase ?? (ready ? "ready" : "downloading"), head }, active: !ready } }));
  setPluginHostRuntime({ canWrite: () => true, call, openHelpProject, helpProjectRoots: () => ["/games"], upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  dispose = registerGearZeroSyncBridge({ isLocal: () => true });
  const identity = { pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor", instanceId: "lobby", machineId: "local", contextId: "local" };
  const session = new PluginBridgeSession(identity, () => true);
  const request = (nonce: string) => ({ type: "cadre-plugin-bridge.call" as const, ...identity, nonce, ts: Date.now(), method: "help.open", params: { requestId: "help_1" } });
  expect((await session.handle(request("pending")))?.type).toBe("cadre-plugin-bridge.error");
  expect(openHelpProject).not.toHaveBeenCalled();
  ready = true;
  expect((await session.handle(request("ready")))?.type).toBe("cadre-plugin-bridge.result");
  expect(call).toHaveBeenLastCalledWith(identity, "help.project", { requestId: "help_1" });
  expect(openHelpProject).toHaveBeenCalledWith(identity, "/games/fix", undefined);
  ready = false; head = "imported-head";
  expect((await session.handle(request("interrupted")))?.type).toBe("cadre-plugin-bridge.result");
  expect(openHelpProject).toHaveBeenCalledTimes(2);
  head = undefined; ready = true;
  for (phase of ["scope", "conflicts"]) {
    expect((await session.handle(request(phase)))?.type).toBe("cadre-plugin-bridge.result");
  }
  expect(openHelpProject).toHaveBeenCalledTimes(4);
  session.dispose();
});

it("opens a host-owned folder picker without reading the stale project and cancels it when the frame closes", async () => {
  let receivedSignal: AbortSignal | undefined;
  const chooseSyncFolder = vi.fn(async (_identity, _flow, _environment, signal: AbortSignal) => {
    receivedSignal = signal;
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const call = vi.fn();
  setPluginHostRuntime({ canWrite: () => true, call, chooseSyncFolder, upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  dispose = registerGearZeroSyncBridge({ isLocal: () => true });
  const identity = { pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.editor", instanceId: "folder", machineId: "local", contextId: "local", workspacePath: "/missing" };
  const session = new PluginBridgeSession(identity, () => true);
  const result = session.handle({ type: "cadre-plugin-bridge.call", ...identity, nonce: "choose", ts: Date.now(), method: "workspace.choose", params: { flow: "download", environment: "staging" } });
  await vi.waitFor(() => expect(chooseSyncFolder).toHaveBeenCalledOnce());
  expect(chooseSyncFolder.mock.calls[0]![1]).toBe("download");
  expect(call).not.toHaveBeenCalled();
  session.dispose(); await result;
  expect(receivedSignal?.aborted).toBe(true);
});


it.each([["cadre.gear-zero-sync", "cadre.gear-zero-sync.editor"], ["cadre.gear-zero-help", "cadre.gear-zero-help.delivery"]])("acknowledges %s navigation in the host without a daemon request", async (pluginId, contributionId) => {
  const call = vi.fn();
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null, download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  dispose = registerGearZeroSyncBridge({ isLocal: () => true });
  const identity = { pluginId, contributionId, instanceId: "ack", machineId: "local", contextId: "local", workspacePath: "/games" };
  const session = new PluginBridgeSession(identity, () => true);
  const result = await session.handle({ type: "cadre-plugin-bridge.call", ...identity, nonce: "ack", ts: Date.now(), method: "flow.ack", params: { flowRequest: 1 } });
  expect(result?.type).toBe("cadre-plugin-bridge.result");
  expect(call).not.toHaveBeenCalled();
  session.dispose();
});

it("uploads an 8 MiB cover through binary input without lifting the JSON limit", async () => {
  const call = vi.fn(async () => ({ ok: true, value: { coverId: "new" } }));
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  dispose = registerGearZeroSyncBridge({ isLocal: () => true });
  const identity = { pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.editor", instanceId: "cover", machineId: "local", contextId: "local", workspacePath: "/games/test" };
  const session = new PluginBridgeSession(identity, () => true);
  const bytes = new Uint8Array(8 * 1024 * 1024).fill(7);
  const request = { type: "cadre-plugin-bridge.call" as const, ...identity, nonce: "cover", ts: Date.now(), method: "cover.upload", params: { gameId: "game", versionId: "v2", expectedCoverId: "old", expectedAccountId: "owner" }, bytes: bytes.buffer };
  expect((await session.handle(request))?.type).toBe("cadre-plugin-bridge.result");
  expect(call).toHaveBeenCalledWith(identity, "cover.upload", expect.objectContaining({ ...request.params, contentBase64: Buffer.from(bytes).toString("base64") }));
  expect((await session.handle({...request, nonce:"oversized", bytes:new ArrayBuffer(bytes.length+1)}))?.type).toBe("cadre-plugin-bridge.error");
  expect((await session.handle({...request, nonce:"json", bytes:undefined, params:{...request.params,contentBase64:Buffer.from(bytes).toString("base64")}}))?.type).toBe("cadre-plugin-bridge.error");
  expect(call).toHaveBeenCalledTimes(1);
  session.dispose();
});
