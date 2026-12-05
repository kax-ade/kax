import { PLUGIN_ID, EDITOR_ID, METHODS } from "@cadre/gear-zero-sync-plugin/contract";
import { PLUGIN_ID as HELP_PLUGIN_ID, EDITOR_ID as HELP_EDITOR_ID, DELIVERY_EDITOR_ID, METHODS as HELP_METHODS, DELIVERY_METHODS } from "@cadre/gear-zero-help-plugin/contract";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import { GearZeroSyncTasks, ackSyncFocus, focusSyncEnvironment, syncEnvironment } from "./gearZeroSyncTasks.js";
import type { State } from "@cadre/gear-zero-sync-plugin/contract";
import { encodeBase64 } from "../components/terminal/ptyStream.js";
import { registerGearZeroArcadeBridge } from "./gearZeroArcadeBridge.js";
import { saveStudioExport } from "../platform/studio-export.js";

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
  const disposers: (() => void)[] = [registerGearZeroArcadeBridge(options)];
  let savingAttachment = false;
  for (const [pluginId, editorId, methods] of [[PLUGIN_ID, EDITOR_ID, [...METHODS, "open.help", "workspace.choose", "flow.ack"]], [HELP_PLUGIN_ID, DELIVERY_EDITOR_ID, [...DELIVERY_METHODS, "help.lobby", "flow.ack"]]] as const) {
    for (const method of methods) disposers.push(registerMachinePluginBridgeMethod(pluginId, editorId, method, {
      requiresWrite: true,
      inputBytesLimit: method === "cover.upload" ? 8 * 1024 * 1024 : undefined,
      handler: async (params, identity, context) => {
        if (!options.isLocal(identity)) throw new Error("Gear Zero 需要本机桌面工作区。");
        if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 1_100_000) throw new Error("同步参数无效。");
        const values = { environment: syncEnvironment(identity), ...params as Record<string, unknown> }, runtime = requirePluginHostRuntime();
        if (method === "cover.upload") {
          if (!context.bytes?.byteLength || context.bytes.byteLength > 8 * 1024 * 1024) throw new Error("请选择不超过 8 MiB 的图片。");
          Object.assign(values, { contentBase64: encodeBase64(context.bytes) });
        }
        if (typeof values.environment === "string") focusSyncEnvironment(identity, values.environment);
        if (method === "help.lobby") {
          if (!runtime.openHelpLobby) throw new Error("当前客户端不支持接单大厅，请升级。");
          await runtime.openHelpLobby(identity, typeof values.environment === "string" ? values.environment : undefined);
          return binary({ ok: true, value: { opened: true } });
        }
        if (method === "flow.ack") { ackSyncFocus(identity, (values as Record<string, unknown>).flowRequest); return binary({ ok: true, value: {} }); }
        if (method === "workspace.choose") {
          const flow = (values as Record<string, unknown>).flow;
          if (!runtime.chooseSyncFolder || (flow !== "upload" && flow !== "download")) return binary({ ok: false, error: { message: "无法选择本地目录，请重试。" } });
          const abort = new AbortController();
          const cleanup = context.registerCleanup(() => abort.abort());
          try { await runtime.chooseSyncFolder(identity, flow, typeof values.environment === "string" ? values.environment : undefined, abort.signal); }
          catch (error) {
            const safe = ["请切回本机工作区。", "此目录已属于其他项目。", "所选目录与注册目录不一致，请重新选择。", "请从项目列表打开 Gear Zero Sync。"];
            const message = error instanceof Error && safe.includes(error.message) ? error.message : "无法选择本地目录，请重试。";
            return binary({ ok: false, error: { message } });
          }
          finally { cleanup(); }
          return binary({ ok: true, value: {} });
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
        const observed = tasks.observe(identity, method, values, result, generation) as { ok?: boolean; value?: Record<string, unknown> };
        if (method === "status" && observed.ok && observed.value) observed.value.workspacePath = identity.workspacePath;
        return binary(observed);
      },
    }));
  }
  for (const method of [...HELP_METHODS, "help.open", "help.roots", "help.attachment.save"] as const) {
    disposers.push(registerMachinePluginBridgeMethod(HELP_PLUGIN_ID, HELP_EDITOR_ID, method, {
      requiresWrite: true,
      handler: async (params, identity, context) => {
        if (!options.isLocal(identity)) throw new Error("接单助手需要本机 macOS 连接。");
        const runtime = requirePluginHostRuntime();
        if (method === "help.roots") return { ok: true, value: { items: runtime.helpProjectRoots?.(identity) ?? [] } };
        if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 24_000) throw new Error("协助参数无效。");
        const values: Record<string, unknown> = { environment: syncEnvironment(identity), ...params as Record<string, unknown> };
        if (typeof values.environment === "string") focusSyncEnvironment(identity, values.environment);
        const generation = tasks.generation(identity, values.environment);
        if (method === "help.attachment.save") {
          const failure = (message: string) => binary({ ok: false, error: { code: "HELP_ATTACHMENT_SAVE", message } });
          const name = values.fileName, size = values.sizeBytes;
          // eslint-disable-next-line no-control-regex -- a control character, matched on purpose
          if (typeof name !== "string" || !name || name.length > 255 || /[\\/:\x00-\x1f]/.test(name)
            || !/\.(png|jpe?g|webp|gif|ase|aseprite|json|zip)$/i.test(name)) return failure("附件文件名或格式不支持。");
          if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > 128 * 1024 * 1024) return failure("附件大小无效或超过 128 MiB，请刷新后重试。");
          if (savingAttachment) return failure("另一个附件正在保存，请完成或取消保存对话框。");
          savingAttachment = true;
          let closed = false;
          let cleanup = () => {};
          const current = () => !closed && generation === tasks.generation(identity, values.environment)
            && syncEnvironment(identity) === values.environment
            && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId);
          try {
            cleanup = context.registerCleanup(() => { closed = true; });
            const bytes = new Uint8Array(size);
            let total = 0;
            for (let offset = 0; ; offset += 4 * 1024 * 1024) {
              if (!current()) return failure("附件下载已取消，请刷新任务。");
              const result = await runtime.call(identity, "help.attachment", { ...values, offset }) as { ok?: boolean; value?: { base64?: string } };
              if (!current()) return failure("附件下载已取消，请刷新任务。");
              if (!result.ok) return binary(result);
              if (typeof result.value?.base64 !== "string") return failure("附件数据不完整，请重试。");
              const chunk = Uint8Array.from(atob(result.value.base64), c => c.charCodeAt(0));
              if (chunk.length > 4 * 1024 * 1024 || total + chunk.length > size) return failure("附件数据不完整，请重试。");
              bytes.set(chunk, total); total += chunk.length;
              if (chunk.length < 4 * 1024 * 1024) break;
            }
            if (total !== size) return failure("附件数据不完整，请重试。");
            // WKWebView cannot reliably save a blob navigation from the opaque
            // plugin frame. Reuse the bounded native save dialog used by Studio.
            return binary({ ok: true, value: await saveStudioExport(name, "application/octet-stream", bytes) });
          } catch {
            // Native or transport exceptions may contain private host details.
            return failure("附件保存失败，请重试。");
          } finally { savingAttachment = false; cleanup(); }
        }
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
