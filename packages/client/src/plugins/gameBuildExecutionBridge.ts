import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
const METHODS = ["run.list", "run.read", "run.start", "run.approve", "run.stop", "run.resume", "run.wrap", "run.land", "run.repair", "run.acceptRepair", "run.observeLanding", "run.resolve", "run.recover", "run.abandon"];
/** The owner's accepted settings and every subsequent control pass through the host. */
export function registerGameBuildExecutionBridge(): () => void {
  const disposers = METHODS.map(method => registerMachinePluginBridgeMethod("cadre.game-build", "cadre.game-build.execution-editor", method, {
    requiresWrite: method !== "run.list" && method !== "run.read", effect: method === "run.list" || method === "run.read" ? "read" : "confirm",
    handler: async (params, identity) => {
      const answer = await requirePluginHostRuntime().call(identity, method, params);
      const bytes = new TextEncoder().encode(JSON.stringify(answer));
      if (bytes.byteLength > 5 * 1024 * 1024) throw new Error("Build execution history exceeds its transfer bound.");
      return pluginBridgeBinaryResult(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), { encoding: "json" });
    },
  }));
  return () => disposers.forEach(dispose => dispose());
}
