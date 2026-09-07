import { PLUGIN_ID, EDITOR_ID, METHODS } from "@cadre/gear-zero-sync-plugin/contract";
import { registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";

export function registerGearZeroSyncBridge(options: { isLocal(identity: PluginMachineBridgeIdentity): boolean }): () => void {
  const disposers = METHODS.map(method => registerMachinePluginBridgeMethod(PLUGIN_ID, EDITOR_ID, method, {
    requiresWrite: true,
    handler: async (params, identity) => {
      if (!options.isLocal(identity)) throw new Error("Gear Zero Sync 需要本机桌面工作区。");
      if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 1_100_000) throw new Error("同步参数无效。");
      return requirePluginHostRuntime().call(identity, method, params as Record<string, unknown>);
    },
  }));
  return () => disposers.forEach(dispose => dispose());
}
