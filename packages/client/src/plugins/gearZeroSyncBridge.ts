import { PLUGIN_ID, EDITOR_ID, METHODS } from "@cadre/gear-zero-sync-plugin/contract";
import { registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import { GearZeroSyncTasks } from "./gearZeroSyncTasks.js";

export function registerGearZeroSyncBridge(options: { isLocal(identity: PluginMachineBridgeIdentity): boolean }): () => void {
  const tasks = new GearZeroSyncTasks((identity, method, params) => requirePluginHostRuntime().call(identity, method, params),
    identity => {
      const runtime = requirePluginHostRuntime();
      return options.isLocal(identity as PluginMachineBridgeIdentity)
        && runtime.isPluginInstalled?.(PLUGIN_ID) !== false
        && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId);
    });
  const disposers = METHODS.map(method => registerMachinePluginBridgeMethod(PLUGIN_ID, EDITOR_ID, method, {
    requiresWrite: true,
    handler: async (params, identity) => {
      if (!options.isLocal(identity)) throw new Error("Gear Zero Sync 需要本机桌面工作区。");
      if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 1_100_000) throw new Error("同步参数无效。");
      const generation = tasks.generation(identity);
      const result = await requirePluginHostRuntime().call(identity, method, params as Record<string, unknown>);
      return tasks.observe(identity, method, params as Record<string, unknown>, result, generation);
    },
  }));
  return () => { tasks.dispose(); disposers.forEach(dispose => dispose()); };
}
