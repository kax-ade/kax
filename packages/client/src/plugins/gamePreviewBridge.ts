import { registerGamePreviewEvidenceBridge } from "./gamePreviewEvidenceBridge.js";
import type { EvidenceScope } from "../evidence/schema.js";
import type { EvidenceDraft } from "../evidence/controller.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime, pluginHostRuntime } from "./hostRuntime.js";
import { GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, gamePreviewFrame, gamePreviewNative, resetGamePreviewFrames } from "./gamePreviewNative.js";
import { registerGamePreviewBuildBridge, type GamePreviewBuildOptions } from "./gamePreviewBuildBridge.js";
import type { Run } from "@cadre/game-preview-plugin/contract";

type Options = GamePreviewBuildOptions & {
  evidenceScope?(identity: PluginMachineBridgeIdentity): EvidenceScope | undefined;
  prepareEvidence?(identity: PluginMachineBridgeIdentity, draft: EvidenceDraft, current: () => boolean): Promise<unknown>;
  observe?(runId: string): Promise<unknown>; capture?(runId: string): Promise<unknown>;
  controls?(runId: string): Promise<unknown>; control?(runId: string, command: Record<string, unknown>): Promise<unknown>;
  sourcePrepare?(runId: string): Promise<unknown>; sourceSave?(runId: string, token: string): Promise<unknown>;
  input?(runId: string, actions: unknown[]): Promise<unknown> };
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0");
function paramsFor(method: string, value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value)) throw new Error("Invalid game preview parameters");
  const params = value as Record<string, unknown>;
  const keys = ["inspect", "run.start"].includes(method) ? ["directory", "entry"] : method === "host.capabilities" ? [] : method === "game.input" ? ["runId", "actions"] : method === "game.control" ? ["runId", "command"] : method === "game.source.save" ? ["runId", "token"] : ["runId"];
  if (Object.keys(params).some(key => !keys.includes(key)) || keys.some(key => !["actions", "command"].includes(key) && !text(params[key]))) throw new Error("Invalid game preview parameters");
  if (method === "game.control") validateControl(params.command);
  if (method === "game.source.save" && (typeof params.token !== "string" || !/^[a-f0-9-]{36}$/.test(params.token))) throw new Error("Invalid source preview token");
  if (method === "game.input") {
    if (!Array.isArray(params.actions) || params.actions.length < 1 || params.actions.length > 32) throw new Error("Invalid game input");
    for (const action of params.actions) {
      if (!action || typeof action !== "object" || Array.isArray(action)) throw new Error("Invalid game input");
      const value = action as Record<string, unknown>;
      if (value.kind === "key" && Object.keys(value).sort().join() === "key,kind,pressed" && typeof value.pressed === "boolean"
        && typeof value.key === "string" && (/^[a-zA-Z0-9]$/.test(value.key) || ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Escape", "Space"].includes(value.key))) continue;
      if (value.kind === "reset" && Object.keys(value).length === 1) continue;
      if (value.kind === "pointer" && Object.keys(value).sort().join() === "button,kind,phase,x,y"
        && ["down", "up", "move"].includes(value.phase as string) && [0, 1, 2].includes(value.button as number)
        && [value.x, value.y].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1)) continue;
      throw new Error("Invalid game input");
    }
  }
  return params;
}

function validateControl(command: unknown): asserts command is Record<string, unknown> {
  const invalid = () => { throw new Error("Invalid Live control"); };
  const id = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
  if (!command || typeof command !== "object" || Array.isArray(command)) return invalid();
  const value = command as Record<string, unknown>;
  const fields: Record<string, string[]> = {pause:["paused"],rate:["rate"],start:["startId","seed"],reset:["seed","clearRuntimeSaves","saveScope"],setValues:["changes"]};
  if (typeof value.kind !== "string" || !Object.hasOwn(fields, value.kind) || !id(value.schemaRevision)) return invalid();
  const allowed = ["kind","schemaRevision",...fields[value.kind]!];
  if (Object.keys(value).some(key => !allowed.includes(key)) || allowed.some(key => key !== "saveScope" && !Object.hasOwn(value,key))) return invalid();
  if (value.kind === "pause" && typeof value.paused !== "boolean" || value.kind === "rate" && ![1,2,4].includes(value.rate as number)) return invalid();
  if (["start","reset"].includes(value.kind) && !(typeof value.seed === "number" && Number.isInteger(value.seed) && value.seed >= 0 && value.seed <= 0xffffffff)) return invalid();
  if (value.kind === "start" && !id(value.startId)) return invalid();
  if (value.kind === "reset") {
    if (typeof value.clearRuntimeSaves !== "boolean" || value.clearRuntimeSaves !== (value.saveScope !== undefined)) return invalid();
    if (value.clearRuntimeSaves) {
      const scope = value.saveScope as Record<string, unknown>;
      if (!scope || typeof scope !== "object" || Array.isArray(scope) || Object.keys(scope).sort().join() !== "id,revision" || !id(scope.id) || !id(scope.revision)) return invalid();
    }
  }
  if (value.kind === "setValues") {
    if (!Array.isArray(value.changes) || !value.changes.length || value.changes.length > 32) return invalid();
    const ids = new Set();
    for (const item of value.changes) {
      if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).sort().join() !== "id,value" || !id(item.id) || ids.has(item.id)
        || !(typeof item.value === "boolean" || typeof item.value === "number" && Number.isFinite(item.value) && Math.abs(item.value) <= 1e9 || typeof item.value === "string" && item.value.length > 0 && item.value.length <= 160 && !item.value.includes("\0"))) return invalid();
      ids.add(item.id);
    }
  }
}

/** The frame receives public status only; native address and attachment are host-owned. */
export function registerGamePreviewBridge(options: Options): () => void {
  const native = options.native ?? gamePreviewNative;
  const supported = (identity: PluginMachineBridgeIdentity) => native.supported() && options.isLocal(identity);
  const disposers: (() => void)[] = [registerGamePreviewBuildBridge(options)];
  if (options.evidenceScope) disposers.push(registerGamePreviewEvidenceBridge({
    scopeFor: identity => supported(identity) ? options.evidenceScope!(identity) : undefined,
    native,
    capture: options.capture ?? (async runId => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_capture", { runId }); }),
    ...(options.prepareEvidence ? { prepare: options.prepareEvidence } : {}),
  }));
  disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, "host.capabilities", {
    handler: (params, identity, context) => {
      paramsFor("host.capabilities", params);
      let evidence = false;
      try { evidence = supported(identity) && context.canWrite && !!options.evidenceScope && options.evidenceScope(identity) !== undefined; } catch { /* Storage availability is reported as a capability. */ }
      return { receiptHandoff: true, native: supported(identity), canWrite: context.canWrite, evidence,
        evidenceReason: evidence ? undefined : "Local evidence custody or storage is unavailable in this profile.",
        reason: !supported(identity) ? "Game Preview requires a direct connection to this Mac's desktop." : !context.canWrite ? "Only the local machine owner can play a build." : undefined };
    },
  }));
  for (const method of ["inspect", "run.start", "run.poll", "run.stop", "game.observe", "game.capture", "game.input", "game.controls", "game.control", "game.source.prepare", "game.source.save"]) {
    disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, method, {
      requiresWrite: true,
      handler: async (params, identity, context) => {
        const payload = paramsFor(method, params), frame = gamePreviewFrame(identity);
        if (!frame) throw new Error("This preview tab is no longer available");
        if (!supported(identity)) throw new Error("Game Preview requires the local Mac desktop");
        if (!["inspect", "run.start"].includes(method) && payload.runId !== frame.runId) throw new Error("This preview belongs to another tab");
        let cancelled = false, ownedRunId: string | undefined;
        if (method !== "run.start") {
          // Inspection owns no run; other operations retain only their original run.
          const operationRunId = method === "inspect" ? undefined : frame.runId;
          context.registerCleanup(() => {
            cancelled = true;
            if (operationRunId && frame.runId === operationRunId) frame.revoke();
          });
        }
        const runtime = requirePluginHostRuntime();
        const startEligible = method === "run.start" ? frame.startEligibility() : () => true;
        const current = () => !cancelled && gamePreviewFrame(identity) === frame && supported(identity) && pluginHostRuntime() === runtime
          && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId) && startEligible();
        if (!current()) throw new Error("The preview context changed");
        if (method.startsWith("game.")) {
          const runId = frame.runId;
          if (!runId || frame.failure || !frame.nativeAttached) throw new Error("The native game is unavailable");
          const calls = frame.nativeCalls;
          const answer = await calls.user(async () => {
            if (!current() || frame.runId !== runId || !frame.nativeAttached) throw new Error("The preview context changed");
            let answer: unknown;
          if (method === "game.observe") {
            const observe = options.observe ?? (async (id: string) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_observe", { runId: id }); });
            answer = await observe(runId);
          } else if (method === "game.capture") {
            const capture = options.capture ?? (async (id: string) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_capture", { runId: id }); });
            answer = await capture(runId);
          } else if (method === "game.controls") {
            const controls = options.controls ?? (async (id: string) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_controls", { runId: id }); });
            answer = await controls(runId);
          } else if (method === "game.control") {
            const control = options.control ?? (async (id: string, command: Record<string, unknown>) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_control", { runId: id, command }); });
            answer = await control(runId, payload.command as Record<string, unknown>);
          } else if (method === "game.source.prepare") {
            const prepare = options.sourcePrepare ?? (async (id: string) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_source_prepare", {runId:id}); });
            answer = await prepare(runId);
          } else if (method === "game.source.save") {
            const save = options.sourceSave ?? (async (id: string, token: string) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_source_save", {runId:id,token}); });
            answer = await save(runId,payload.token as string);
          } else {
            const input = options.input ?? (async (id: string, actions: unknown[]) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_input", { runId: id, actions }); });
            answer = await input(runId, payload.actions as unknown[]);
          }
            return answer;
          });
          if (!current() || frame.runId !== runId || !frame.nativeActive) throw new Error("The preview context changed");
          if (method === "game.capture") {
            const image = answer as {mime?: unknown; base64?: unknown; width?: unknown; height?: unknown};
            if (!image || image.mime !== "image/png" || typeof image.base64 !== "string" || image.base64.length > 5_592_408
              || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.base64) || ![image.width, image.height].every(n => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 2048)) throw new Error("Invalid game snapshot");
            const bytes = Uint8Array.from(atob(image.base64), character => character.charCodeAt(0));
            if (bytes.byteLength > 4 * 1024 * 1024 || ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) throw new Error("Invalid game snapshot");
            return pluginBridgeBinaryResult(bytes, {source: "untrusted-game", mime: "image/png", width: image.width, height: image.height});
          }
          return { ok: true, value: answer };
        }
        const reservation = method === "run.start" ? frame.reserveStart() : undefined;
        if (method === "run.start") {
          if (!reservation) throw new Error("Stop the current game before starting another build");
          context.registerCleanup(() => {
            cancelled = true; reservation.release();
            if (ownedRunId && frame.runId === ownedRunId) frame.revoke();
          });
        }
        try {
          if (method === "run.start" && (!current() || !reservation?.valid())) throw new Error("The preview context changed");
          const answer = await runtime.call(identity, method, payload) as { ok?: boolean; value?: {run?: Run} };
          const run = answer?.ok === true ? answer.value?.run : undefined;
          if (!current() || method === "run.start" && (!reservation?.valid() || frame.nativeActive || frame.nativeAttached)) {
            if (method === "run.start" && run && text(run.id)) await runtime.call(identity, "run.stop", {runId: run.id}).catch(() => undefined);
            throw new Error("The preview context changed");
          }
          if (run && text(run.id)) {
            if (method === "run.start") {
              const capture = run.capture;
              if (!capture || typeof capture.revision !== "string" || !/^[a-f0-9]{64}$/.test(capture.revision)
                || !text(capture.directory) || !text(capture.entry)
                || capture.entry.startsWith("/") || capture.entry.includes("\\")
                || capture.entry.includes(":") || capture.entry.split("/").some(part => !part || part === "." || part === "..")) {
                await runtime.call(identity, "run.stop", {runId: run.id}).catch(() => undefined);
                throw new Error("The preview did not return a valid captured revision");
              }
              ownedRunId = run.id;
              frame.bindCaptured(run, native, current, runId => runtime.call(identity, "run.stop", {runId}));
            }
            else if (run.id !== frame.runId || payload.runId !== frame.runId) throw new Error("Preview returned another run's status");
            if (method === "run.poll" && frame.captureBinding && (run.capture?.revision !== frame.captureBinding.revision
              || run.capture?.entry !== frame.captureBinding.entry || run.capture?.directory !== frame.captureBinding.directory)) {
              frame.stopAndDetach();
              throw new Error("The preview captured revision changed");
            }
            if (run.state !== "running") frame.finish();
            return {...answer, value: {...answer.value, native: frame.nativeAttached ? "attached" : frame.nativeActive ? "attaching" : "detached",
              ...(frame.failure ? {nativeError: frame.failure} : {})}};
          }
          return answer;
        } finally { reservation?.release(); }
      },
    }));
  }
  disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, "host.viewport", {
    handler: (params, identity) => {
      if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Invalid viewport");
      const value = params as Record<string, unknown>;
      if (Object.keys(value).some(key => !["runId", "viewport"].includes(key))) throw new Error("Invalid viewport");
      const frame = gamePreviewFrame(identity), rect = value.viewport;
      if (!frame || (value.runId !== undefined && value.runId !== frame.runId) || !rect || typeof rect !== "object" || Array.isArray(rect)) throw new Error("Invalid viewport owner");
      const bounds = rect as Record<string, unknown>;
      if (Object.keys(bounds).some(key => !["x", "y", "width", "height", "visible"].includes(key))
        || ![bounds.x, bounds.y, bounds.width, bounds.height].every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1_000_000)
        || (bounds.width as number) < 0 || (bounds.height as number) < 0 || typeof bounds.visible !== "boolean") throw new Error("Invalid viewport bounds");
      frame.setHint({x: bounds.x as number, y: bounds.y as number, width: bounds.width as number, height: bounds.height as number,
        visible: value.runId !== undefined && bounds.visible});
      return {accepted: true};
    },
  }));
  return () => { resetGamePreviewFrames(); for (const dispose of disposers) dispose(); };
}
