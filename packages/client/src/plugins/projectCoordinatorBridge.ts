import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
const METHODS = ["thread.list", "thread.create", "thread.dispatch", "thread.checkpoint", "thread.turn", "thread.note", "thread.resolve", "thread.reopen", "thread.delete", "thread.preview", "thread.land", "thread.repair", "thread.adopt", "thread.reconcile"];
/** Explicit host confirmation for coordinator mutations and bounded binary JSON for histories. */
export function registerProjectCoordinatorBridge(): () => void {
  const disposers = METHODS.map(method => registerMachinePluginBridgeMethod("cadre.project-coordinator", "cadre.project-coordinator.editor", method, {
    requiresWrite: method !== "thread.list", effect: method === "thread.list" ? "read" : "confirm",
    handler: async (params, identity) => {
      const answer = await requirePluginHostRuntime().call(identity, method, params);
      const bytes = new TextEncoder().encode(JSON.stringify(answer));
      if (bytes.byteLength > 3 * 1024 * 1024) throw new Error("Coordinator history exceeds its transfer bound");
      return pluginBridgeBinaryResult(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), { encoding: "json" });
    },
  }));
  return () => disposers.forEach(dispose => dispose());
}
