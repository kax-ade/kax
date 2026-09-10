import { PLUGIN_ID, EDITOR_ID, METHODS, HELP_EDITOR_ID, HELP_METHODS } from "@cadre/gear-zero-sync-plugin/contract";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import { GearZeroSyncTasks } from "./gearZeroSyncTasks.js";
import type { State } from "@cadre/gear-zero-sync-plugin/contract";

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
      const observed = tasks.observe(identity, method, params as Record<string, unknown>, result, generation);
      // Full manifests and sync state can exceed the bridge's 64 KiB JSON ceiling.
      const encoded = new TextEncoder().encode(JSON.stringify(observed ?? null));
      const bytes = encoded instanceof Uint8Array ? encoded : new Uint8Array(encoded);
      return pluginBridgeBinaryResult(bytes, { encoding: "json" });
    },
  }));
  for (const method of [...HELP_METHODS, "help.open", "help.roots"] as const) {
    disposers.push(registerMachinePluginBridgeMethod(PLUGIN_ID, HELP_EDITOR_ID, method, {
      requiresWrite: true,
      handler: async (params, identity) => {
        if (!options.isLocal(identity)) throw new Error("房间协助需要本机 macOS 连接。");
        const runtime = requirePluginHostRuntime();
        if (method === "help.roots") return { ok: true, value: { items: runtime.helpProjectRoots?.(identity) ?? [] } };
        if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 24_000) throw new Error("协助参数无效。");
        const response = await runtime.call(identity, method === "help.open" ? "help.project" : method, params) as { ok?: boolean; value?: { path?: string; active?: boolean; state?: State } };
        if (method === "help.open" && response.ok) {
          if (!response.value?.path || (!response.value.state?.head && (response.value.active || response.value.state?.phase !== "ready"))) throw new Error("请先完成源码下载。");
          if (!runtime.openHelpProject) throw new Error("当前客户端不支持导入项目，请升级。");
          await runtime.openHelpProject(identity, response.value.path);
        }
        // Normalize cross-realm TextEncoder output for the binary bridge (including jsdom).
        const encoded = new TextEncoder().encode(JSON.stringify(response));
        const bytes = encoded instanceof Uint8Array ? encoded : new Uint8Array(encoded);
        return pluginBridgeBinaryResult(bytes, { encoding: "json" });
      },
    }));
  }
  return () => { tasks.dispose(); disposers.forEach(dispose => dispose()); };
}
