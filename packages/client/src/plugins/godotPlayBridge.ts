import {
  GODOT_PLAY_EDITOR_CONTRIBUTION, GODOT_PLAY_METHODS, GODOT_PLAY_PLUGIN_ID, GODOT_PLAY_WRITE_METHODS,
  type GodotPlayEnvelope, type GodotPlayRun, type GodotPlayViewport,
} from "@cadre/godot-play-plugin/contract";
import { registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { pluginHostRuntime, requirePluginHostRuntime } from "./hostRuntime.js";
import { godotPlayFrame, tauriGodotNative, type GodotNativeApi } from "./godotPlayNative.js";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096;
const active = (run: GodotPlayRun) => run.state === "starting" || run.state === "running";

function paramsFor(method: string, params: unknown): Record<string, unknown> {
  if (!record(params)) throw new Error("Invalid Godot Play parameters");
  const keys = method === "scene.list" ? ["projectId"] : method === "run.start" ? ["projectId", "scenePath"]
    : method === "run.stop" ? ["runId"] : method === "run.poll" ? ["runId", "cursor"] : [];
  if (Object.keys(params).some(key => !keys.includes(key))) throw new Error("Unexpected Godot Play parameters");
  if (["scene.list", "run.start"].includes(method) && !text(params.projectId)) throw new Error("Select a project");
  if (params.scenePath !== undefined && !text(params.scenePath)) throw new Error("Invalid scene path");
  if (["run.stop", "run.poll"].includes(method) && !text(params.runId)) throw new Error("Missing run identity");
  if (method === "run.poll" && (!Number.isSafeInteger(params.cursor) || (params.cursor as number) < 0)) throw new Error("Invalid log cursor");
  return params;
}

function viewportParams(params: unknown): { runId?: string; viewport: GodotPlayViewport } {
  if (!record(params) || Object.keys(params).some(key => !["runId", "viewport"].includes(key)) || !record(params.viewport)) throw new Error("Invalid viewport hint");
  const viewport = params.viewport;
  if (Object.keys(viewport).some(key => !["x", "y", "width", "height", "visible"].includes(key))
    || ![viewport.x, viewport.y, viewport.width, viewport.height].every(value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1_000_000)
    || (viewport.width as number) < 0 || (viewport.height as number) < 0 || typeof viewport.visible !== "boolean"
    || (params.runId !== undefined && !text(params.runId))) throw new Error("Invalid viewport bounds");
  return { ...(params.runId === undefined ? {} : { runId: params.runId as string }), viewport: viewport as unknown as GodotPlayViewport };
}

/** Only the local desktop host may admit native execution; the daemon independently checks ownership. */
export function registerGodotPlayBridge(options: { isLocal(identity: PluginMachineBridgeIdentity): boolean; workspaceFor(identity: PluginMachineBridgeIdentity): string | undefined; native?: GodotNativeApi }): () => void {
  const native = options.native ?? tauriGodotNative;
  const supported = (identity: PluginMachineBridgeIdentity) => native.supported() && options.isLocal(identity);
  const disposers: (() => void)[] = [];
  disposers.push(registerMachinePluginBridgeMethod(GODOT_PLAY_PLUGIN_ID, GODOT_PLAY_EDITOR_CONTRIBUTION, "host.chooseDirectory", {
    requiresWrite: true,
    handler: async (params, identity, context) => {
      paramsFor("host.chooseDirectory", params);
      const frame = godotPlayFrame(identity), runtime = requirePluginHostRuntime();
      if (!frame || frame.disposed || frame.revoked || !supported(identity) || !runtime.chooseGodotDirectory) throw new Error("Directory selection is unavailable");
      const abort = new AbortController();
      const cleanup = context.registerCleanup(() => abort.abort());
      try {
        await runtime.chooseGodotDirectory(identity, abort.signal);
        return { ok: true, value: {} };
      } catch {
        return { ok: false, error: { code: "DIRECTORY_UNAVAILABLE", message: "无法打开所选目录，请确认目录存在且可访问，然后重试。" } };
      } finally { cleanup(); }
    },
  }));
  for (const method of GODOT_PLAY_METHODS) disposers.push(registerMachinePluginBridgeMethod(GODOT_PLAY_PLUGIN_ID, GODOT_PLAY_EDITOR_CONTRIBUTION, method, {
    requiresWrite: GODOT_PLAY_WRITE_METHODS.has(method),
    handler: async (params, identity, context) => {
      const payload = paramsFor(method, params);
      const frame = godotPlayFrame(identity);
      if (!frame) throw new Error("The plugin frame is no longer available");
      if (!supported(identity)) return { ok: false, error: { code: "LOCAL_DESKTOP_REQUIRED", message: "Godot Play 需要本机 Mac 桌面端的直接连接。" } };
      if ((method === "run.poll" || method === "run.stop") && payload.runId !== frame.runId) throw new Error("This game belongs to another plugin tab");
      context.registerCleanup(frame.revoke);
      const runtime = requirePluginHostRuntime();
      const answer = await runtime.call(identity, method, payload) as GodotPlayEnvelope<{ run?: GodotPlayRun }>;
      const run = answer?.ok === true ? answer.value?.run : undefined;
      if (answer?.ok === true && run && text(run.id)) {
        if (method === "run.start") {
          if (frame.disposed || frame.revoked) { await runtime.call(identity, "run.stop", { runId: run.id }); return answer; }
          frame.bind(run.id, native, () => supported(identity) && (pluginHostRuntime()?.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId) ?? false),
            runId => runtime.call(identity, "run.stop", { runId }));
        } else if (run.id !== frame.runId) throw new Error("Godot returned another run's status");
        if (!active(run)) frame.finish();
        if (frame.failure) return { ...answer, value: { ...answer.value, run: { ...run, state: "failed", error: frame.failure } } };
      }
      return answer;
    },
  }));
  disposers.push(registerMachinePluginBridgeMethod(GODOT_PLAY_PLUGIN_ID, GODOT_PLAY_EDITOR_CONTRIBUTION, "host.capabilities", {
    handler: (_params, identity, context) => ({ native: supported(identity), canWrite: context.canWrite,
      workspacePath: options.workspaceFor(identity),
      ...(!supported(identity) ? { reason: "请在本机 Mac 的 Cadre 桌面端，通过本地连接打开 Godot Play。" } : !context.canWrite ? { reason: "运行游戏需要本机工作区的写入权限。" } : {}) }),
  }));
  disposers.push(registerMachinePluginBridgeMethod(GODOT_PLAY_PLUGIN_ID, GODOT_PLAY_EDITOR_CONTRIBUTION, "host.viewport", {
    handler: (params, identity) => {
      const hint = viewportParams(params), frame = godotPlayFrame(identity);
      if (!frame || (hint.runId !== undefined && hint.runId !== frame.runId)) throw new Error("The viewport belongs to another run");
      frame.setHint({ ...hint.viewport, visible: hint.runId !== undefined && hint.viewport.visible });
      return { accepted: true };
    },
  }));
  return () => { for (const dispose of disposers) dispose(); };
}
