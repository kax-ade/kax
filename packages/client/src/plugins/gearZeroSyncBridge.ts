import { PLUGIN_ID, EDITOR_ID, METHODS } from "@cadre/gear-zero-sync-plugin/contract";
import { PLUGIN_ID as HELP_PLUGIN_ID, EDITOR_ID as HELP_EDITOR_ID, DELIVERY_EDITOR_ID, METHODS as HELP_METHODS, DELIVERY_METHODS } from "@cadre/gear-zero-help-plugin/contract";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import { GearZeroSyncTasks, focusSyncEnvironment, syncEnvironment } from "./gearZeroSyncTasks.js";
import type { State } from "@cadre/gear-zero-sync-plugin/contract";

const binary = (response: unknown) => {
  const encoded = new TextEncoder().encode(JSON.stringify(response ?? null));
  return pluginBridgeBinaryResult(encoded instanceof Uint8Array ? encoded : new Uint8Array(encoded), { encoding: "json" });
};

export function registerGearZeroSyncBridge(options: { isLocal(identity: PluginMachineBridgeIdentity): boolean }): () => void {
  const tasks = new GearZeroSyncTasks((identity, method, params) => requirePluginHostRuntime().call(identity, method, params), identity => {
    const runtime = requirePluginHostRuntime();
    return options.isLocal(identity as PluginMachineBridgeIdentity) && runtime.isPluginInstalled?.(identity.pluginId) !== false
      && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId);
  });
  const disposers: (() => void)[] = [];
  for (const [pluginId, editorId, methods] of [[PLUGIN_ID, EDITOR_ID, [...METHODS, "open.help"]], [HELP_PLUGIN_ID, DELIVERY_EDITOR_ID, [...DELIVERY_METHODS, "help.lobby"]]] as const) {
    for (const method of methods) disposers.push(registerMachinePluginBridgeMethod(pluginId, editorId, method, {
      requiresWrite: true,
      handler: async (params, identity) => {
        if (!options.isLocal(identity)) throw new Error("Gear Zero 需要本机桌面工作区。");
        if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 1_100_000) throw new Error("同步参数无效。");
        const values = { environment: syncEnvironment(identity), ...params as Record<string, unknown> }, runtime = requirePluginHostRuntime();
        if (typeof values.environment === "string") focusSyncEnvironment(identity, values.environment);
        if (method === "help.lobby") {
          if (!runtime.openHelpLobby) throw new Error("当前客户端不支持接单大厅，请升级。");
          await runtime.openHelpLobby(identity, typeof values.environment === "string" ? values.environment : undefined);
          return binary({ ok: true, value: { opened: true } });
        }
        const generation = tasks.generation(identity, values.environment);
        const result = await runtime.call(identity, method === "open.help" ? "task.poll" : method, values);
        if (method === "open.help") {
          const response = result as { ok?: boolean; value?: { path?: string; state?: State } };
          if (!response.ok) return binary(response);
          if (!response.value?.state?.binding?.helpRequestId || !response.value.path) throw new Error("当前目录不是接单项目。");
          if (!runtime.openHelpProject || runtime.isPluginInstalled?.(HELP_PLUGIN_ID) === false) throw new Error("请先安装接单助手，再打开交付面板。");
          await runtime.openHelpProject(identity, response.value.path, response.value.state.server);
          return binary({ ok: true, value: { opened: true } });
        }
        return binary(tasks.observe(identity, method, values, result, generation));
      },
    }));
  }
  for (const method of [...HELP_METHODS, "help.open", "help.roots"] as const) {
    disposers.push(registerMachinePluginBridgeMethod(HELP_PLUGIN_ID, HELP_EDITOR_ID, method, {
      requiresWrite: true,
      handler: async (params, identity) => {
        if (!options.isLocal(identity)) throw new Error("接单助手需要本机 macOS 连接。");
        const runtime = requirePluginHostRuntime();
        if (method === "help.roots") return { ok: true, value: { items: runtime.helpProjectRoots?.(identity) ?? [] } };
        if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 24_000) throw new Error("协助参数无效。");
        const values = { environment: syncEnvironment(identity), ...params as Record<string, unknown> };
        if (typeof values.environment === "string") focusSyncEnvironment(identity, values.environment);
        const generation = tasks.generation(identity, values.environment);
        const response = await runtime.call(identity, method === "help.open" ? "help.project" : method, values) as { ok?: boolean; value?: { path?: string; active?: boolean; state?: State } };
        if (method === "help.open" && response.ok) {
          if (!response.value?.path || (!response.value.state?.head && (response.value.active || !["ready", "scope", "conflicts"].includes(response.value.state?.phase ?? "")))) throw new Error("请先完成源码下载。");
          if (!runtime.openHelpProject) throw new Error("当前客户端不支持导入项目，请升级。");
          await runtime.openHelpProject(identity, response.value.path, response.value.state?.server);
        }
        return binary(tasks.observe(identity, method, values, response, generation));
      },
    }));
  }
  return () => { tasks.dispose(); disposers.forEach(dispose => dispose()); };
}
