import { afterEach, expect, it, vi } from "vitest";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeIdentity } from "../workbench/pluginBridge.js";
import { registerGearZeroSyncBridge } from "./gearZeroSyncBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "./hostRuntime.js";

let dispose = () => {};
afterEach(() => { dispose(); resetPluginBridgeMethods(); resetPluginHostRuntime(); });

it("carries a complete large source manifest through the bounded binary channel", async () => {
  const files = Array.from({ length: 1000 }, (_, i) => ({ path: `artifacts/猫咪/${"a".repeat(80)}/${i}.png`, size: 1024, sha256: "a".repeat(64) }));
  const envelope = { ok: true, value: { files } };
  expect(new TextEncoder().encode(JSON.stringify(envelope)).byteLength).toBeGreaterThan(64 * 1024);
  setPluginHostRuntime({ canWrite: () => true, call: async () => envelope, upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  dispose = registerGearZeroSyncBridge({ isLocal: () => true });
  const identity: PluginBridgeIdentity = { pluginId: "gear-zero-sync", contributionId: "gear-zero-sync.editor",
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
  const identity: PluginBridgeIdentity = { pluginId: "gear-zero-sync", contributionId: "gear-zero-sync.editor",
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
  const identity = { pluginId: "gear-zero-help", contributionId: "gear-zero-help.editor", instanceId: "lobby", machineId: "local", contextId: "local" };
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
