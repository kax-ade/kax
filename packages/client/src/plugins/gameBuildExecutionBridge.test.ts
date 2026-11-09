import { afterEach, expect, it, vi } from "vitest";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeCallRequest } from "../workbench/pluginBridge.js";
import { registerGameBuildExecutionBridge } from "./gameBuildExecutionBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "./hostRuntime.js";
const identity = { pluginId: "cadre.game-build", contributionId: "cadre.game-build.execution-editor", instanceId: "test", machineId: "local", workspacePath: "/games/test" };
let nonce = 0;
const request = (method: string): PluginBridgeCallRequest => ({ type: "cadre-plugin-bridge.call", ...identity, nonce: `test-${++nonce}`, ts: Date.now(), method, params: { id: "build", revision: 1 } });
afterEach(() => { resetPluginBridgeMethods(); resetPluginHostRuntime(); });
function setup(answer: unknown) {
  const call = vi.fn(async () => answer);
  setPluginHostRuntime({ canWrite: () => true, call, upload: async () => null, download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  registerGameBuildExecutionBridge(); return call;
}
it("requires host confirmation for acceptance and every build control before forwarding", async () => {
  const call = setup({ ok: true, value: {} }); let allowed = false; const confirm = vi.fn(async () => allowed);
  const session = new PluginBridgeSession(identity, () => true, undefined, confirm);
  for (const method of ["run.start", "run.approve", "run.stop", "run.resume", "run.wrap", "run.land", "run.repair", "run.acceptRepair", "run.observeLanding", "run.resolve", "run.recover", "run.abandon"]) expect((await session.handle(request(method)))?.type).toBe("cadre-plugin-bridge.error");
  expect(confirm).toHaveBeenCalledTimes(12); expect(call).not.toHaveBeenCalled(); allowed = true;
  expect((await session.handle(request("run.start")))?.type).toBe("cadre-plugin-bridge.result"); expect(call).toHaveBeenCalledWith(identity, "run.start", { id: "build", revision: 1 }); session.dispose();
});
it("reads bounded binary evidence without permitting a write or asking confirmation", async () => {
  const answer = { ok: true, value: { output: "x".repeat(70000) } }; const call = setup(answer); const confirm = vi.fn(async () => true);
  const session = new PluginBridgeSession(identity, () => false, undefined, confirm);
  const result = await session.handle(request("run.read")); expect(result?.type).toBe("cadre-plugin-bridge.result");
  if (result?.type !== "cadre-plugin-bridge.result") throw new Error("Missing binary evidence");
  const value = result.result as { encoding: string; bytes: ArrayBuffer }; expect(value.encoding).toBe("json"); expect(JSON.parse(new TextDecoder().decode(value.bytes))).toEqual(answer);
  await session.handle(request("run.resume")); expect(call).toHaveBeenCalledOnce(); expect(confirm).not.toHaveBeenCalled(); session.dispose();
});
