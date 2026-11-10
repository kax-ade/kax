import { registerMachinePluginBridgeMethod } from "../workbench/pluginBridge.js";
import { machinePlugin } from "../workbench/pluginRegistry.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";

/** The viewer's narrow access to the existing Game Design file service. */
export function registerGameModelBridge(): () => void {
  const disposers = ["model.read", "model.apply", "model.replace", "model.rollback"].map(method =>
    registerMachinePluginBridgeMethod("cadre.3d-previewer", "cadre.3d-previewer.editor", method, {
      requiresWrite: method !== "model.read",
      effect: method === "model.read" ? "read" : "confirm",
      async handler(params, identity) {
        if (!machinePlugin(identity.machineId, "cadre.game-design")?.enabled) throw new Error("Enable Game Design for file-backed model actions.");
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Invalid model action parameters.");
        const input = params as Record<string, unknown>;
        // The viewer is bound to one workspace. Subfolder redirection belongs to the catalogue.
        if (input.game !== undefined && input.game !== "") throw new Error("Open the game itself as this viewer's project.");
        return requirePluginHostRuntime().call({ ...identity, pluginId: "cadre.game-design", contributionId: "cadre.game-design.assets" }, method, params);
      },
    }));
  return () => { for (const dispose of disposers) dispose(); };
}
