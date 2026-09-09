import { PLUGIN_ID, EDITOR_ID, METHODS } from "@cadre/gear-zero-sync-plugin/contract";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";

export function registerGearZeroSyncBridge(options: { isLocal(identity: PluginMachineBridgeIdentity): boolean }): () => void {
  const disposers = METHODS.map(method => registerMachinePluginBridgeMethod(PLUGIN_ID, EDITOR_ID, method, {
    requiresWrite: true,
    handler: async (params, identity) => {
      if (!options.isLocal(identity)) throw new Error("Gear Zero Sync 需要本机桌面工作区。");
      if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 1_100_000) throw new Error("同步参数无效。");
      const result = await requirePluginHostRuntime().call(identity, method, params as Record<string, unknown>);
      // Full manifests and sync state can exceed the bridge's 64 KiB JSON ceiling.
      const encoded = new TextEncoder().encode(JSON.stringify(result ?? null));
      const bytes = encoded instanceof Uint8Array ? encoded : new Uint8Array(encoded);
      return pluginBridgeBinaryResult(bytes, { encoding: "json" });
    },
  }));
  return () => disposers.forEach(dispose => dispose());
}
