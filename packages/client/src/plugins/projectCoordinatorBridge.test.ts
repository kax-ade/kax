import { afterEach, expect, it, vi } from "vitest";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeCallRequest } from "../workbench/pluginBridge.js";
import { registerProjectCoordinatorBridge } from "./projectCoordinatorBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "./hostRuntime.js";
const identity = { pluginId: "cadre.project-coordinator", contributionId: "cadre.project-coordinator.editor", instanceId: "test", machineId: "local", workspacePath: "/games/test" };
let nonce = 0;
const request = (method: string): PluginBridgeCallRequest => ({ type: "cadre-plugin-bridge.call", ...identity, nonce: `test-${++nonce}`, ts: Date.now(), method, params: { id: "thread", revision: 1 } });
afterEach(() => { resetPluginBridgeMethods(); resetPluginHostRuntime(); });
function setup(answer: unknown) {
  const call = vi.fn(async () => answer);
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null, download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  registerProjectCoordinatorBridge(); return call;
}
it("keeps every coordinator mutation behind the host confirmation before forwarding", async () => {
  const call = setup({ ok: true, value: {} }); let allowed = false; const confirm = vi.fn(async () => allowed);
  const session = new PluginBridgeSession(identity, () => true, undefined, confirm);
  for (const method of ["thread.create", "thread.dispatch", "thread.checkpoint", "thread.turn", "thread.note", "thread.resolve", "thread.reopen", "thread.delete", "thread.preview", "thread.land", "thread.repair", "thread.adopt", "thread.reconcile", "nested.review", "nested.accept", "nested.reconcile"]) {
    expect((await session.handle(request(method)))?.type).toBe("cadre-plugin-bridge.error");
  }
  expect(confirm).toHaveBeenCalledTimes(16); expect(call).not.toHaveBeenCalled();
  allowed = true; expect((await session.handle(request("thread.land")))?.type).toBe("cadre-plugin-bridge.result");
  expect(call).toHaveBeenCalledWith(identity, "thread.land", { id: "thread", revision: 1 }); session.dispose();
});
it("transfers histories above the inline limit without granting write access", async () => {
  const answer = { ok: true, value: { text: "x".repeat(70000) } }; const call = setup(answer); const confirm = vi.fn(async () => true);
  const session = new PluginBridgeSession(identity, () => false, undefined, confirm);
  const result = await session.handle(request("thread.list")); expect(result?.type).toBe("cadre-plugin-bridge.result");
  if (result?.type !== "cadre-plugin-bridge.result") throw new Error("Missing binary history");
  const value = result.result as { encoding: string; bytes: ArrayBuffer }; expect(value.encoding).toBe("json"); expect(JSON.parse(new TextDecoder().decode(value.bytes))).toEqual(answer);
  await session.handle(request("thread.dispatch")); expect(call).toHaveBeenCalledOnce(); expect(confirm).not.toHaveBeenCalled(); session.dispose();
});

it("permits nested inspection without write access or a confirmation", async () => {
  const call = setup({ ok: true, value: { snapshot: null, classification: "none" } });
  const confirm = vi.fn(async () => false);
  const session = new PluginBridgeSession(identity, () => false, undefined, confirm);
  expect((await session.handle(request("nested.inspect")))?.type).toBe("cadre-plugin-bridge.result");
  expect(call).toHaveBeenCalledWith(identity, "nested.inspect", { id: "thread", revision: 1 });
  expect(confirm).not.toHaveBeenCalled(); session.dispose();
});
