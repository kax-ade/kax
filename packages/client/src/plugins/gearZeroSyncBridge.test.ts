import { afterEach, expect, it, vi } from "vitest";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeIdentity } from "../workbench/pluginBridge.js";
import { registerGearZeroSyncBridge } from "./gearZeroSyncBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "./hostRuntime.js";

afterEach(() => { resetPluginBridgeMethods(); resetPluginHostRuntime(); });

it("forwards project scope and refuses an app frame without a machine", async () => {
  const call = vi.fn(async () => ({ ok: true }));
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  registerGearZeroSyncBridge({ isLocal: () => true });
  const identity: PluginBridgeIdentity = { pluginId: "gear-zero-sync", contributionId: "gear-zero-sync.editor",
    instanceId: "sync-tab", machineId: "local-machine", workspacePath: "/games/test", contextId: "local" };
  const request = (scope: PluginBridgeIdentity) => ({ type: "cadre-plugin-bridge.call" as const,
    nonce: "sync-request", ts: Date.now(), ...scope, method: "status", params: {} });
  const project = new PluginBridgeSession(identity, () => true);
  expect((await project.handle(request(identity)))?.type).toBe("cadre-plugin-bridge.result");
  expect(call).toHaveBeenCalledWith(identity, "status", {});
  const names = { ...request(identity), nonce: "localize-request", method: "presentation.localize", params: { title: "鱼塘小馆" } };
  expect((await project.handle(names))?.type).toBe("cadre-plugin-bridge.result");
  expect(call).toHaveBeenCalledWith(identity, "presentation.localize", { title: "鱼塘小馆" });
  call.mockClear();
  const appIdentity = { ...identity, machineId: undefined, workspacePath: undefined, contextId: undefined };
  const app = new PluginBridgeSession(appIdentity, () => true);
  expect((await app.handle(request(appIdentity)))?.type).toBe("cadre-plugin-bridge.error");
  expect(call).not.toHaveBeenCalled();
  project.dispose(); app.dispose();
});
