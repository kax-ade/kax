import { registerGamePreviewEvidenceBridge } from "./gamePreviewEvidenceBridge.js";
import { registerGamePhoneBridge, type GamePhoneOptions } from "./gamePhoneBridge.js";
import type { EvidenceScope } from "../evidence/schema.js";
import type { EvidenceDraft } from "../evidence/controller.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime, pluginHostRuntime, type PluginHostRuntime } from "./hostRuntime.js";
import { GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, gamePreviewFrame, gamePreviewNative, resetGamePreviewFrames, type GamePreviewFrame } from "./gamePreviewNative.js";
import type { GodotNativeApi } from "./godotPlayNative.js";

type Options = { isLocal(identity: PluginMachineBridgeIdentity): boolean; native?: GodotNativeApi;
  phone?: Omit<GamePhoneOptions,"supported">;
  evidenceScope?(identity: PluginMachineBridgeIdentity): EvidenceScope | undefined;
  prepareEvidence?(identity: PluginMachineBridgeIdentity, draft: EvidenceDraft, current: () => boolean): Promise<unknown>;
  observe?(runId: string): Promise<unknown>; telemetry?(runId: string): Promise<unknown>; capture?(runId: string): Promise<unknown>;
  input?(runId: string, actions: unknown[]): Promise<unknown>; controls?(runId: string): Promise<unknown>; control?(runId: string, command: unknown): Promise<unknown>;
  sourcePrepare?(runId: string): Promise<unknown>; sourceSave?(runId: string, token: string): Promise<unknown>;
  recordStart?(runId: string): Promise<unknown>; recordStop?(runId: string): Promise<unknown>; recordReplay?(runId: string, recording: unknown): Promise<unknown>;
  confirmPacing?(directory: string, revision: string): Promise<boolean> };
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0");
function paramsFor(method: string, value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value)) throw new Error("Invalid game preview parameters");
  const params = value as Record<string, unknown>;
  const keys = ["inspect", "run.start"].includes(method) ? ["directory", "entry"] : method === "host.capabilities" ? []
    : method === "game.input" ? ["runId", "actions"] : method === "game.control" ? ["runId", "command"]
        : method === "game.record.replay" ? ["runId", "recording"] : method === "game.source.save" ? ["runId", "token"]
          : method === "pace.inspect" ? ["directory"] : method === "pace.start" ? ["directory", "revision"]
            : method === "pace.poll" || method === "pace.cancel" ? ["measurementId"]
          : ["runId"];
  if (Object.keys(params).some(key => !keys.includes(key)) || keys.some(key => !["actions", "command", "recording"].includes(key) && !text(params[key]))) throw new Error("Invalid game preview parameters");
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
  if (method === "game.control" && !validControl(params.command)) throw new Error("Invalid game control");
  if (method === "game.record.replay" && !validRecording(params.recording)) throw new Error("Invalid game recording");
  if (method === "game.source.save" && !uuid(params.token)) throw new Error("Invalid source token");
  if (method === "pace.inspect" && !text(params.directory)) throw new Error("Invalid pacing target");
  if (method === "pace.start" && (!text(params.directory) || typeof params.revision !== "string" || !/^[a-f0-9]{64}$/.test(params.revision))) throw new Error("Invalid pacing target");
  return params;
}
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
function validControl(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  if (typeof command.kind !== "string" || typeof command.schemaRevision !== "string" || !/^[-a-zA-Z0-9_.]{1,64}$/.test(command.schemaRevision)) return false;
  if (command.kind === "pause") return Object.keys(command).sort().join() === "kind,paused,schemaRevision" && typeof command.paused === "boolean";
  if (command.kind === "rate") return Object.keys(command).sort().join() === "kind,rate,schemaRevision" && typeof command.rate === "number" && Number.isFinite(command.rate) && command.rate >= 0.25 && command.rate <= 4;
  if (command.kind === "start") return Object.keys(command).sort().join() === "kind,schemaRevision,seed,startId" && typeof command.startId === "string" && text(command.startId) && typeof command.seed === "number" && Number.isSafeInteger(command.seed) && command.seed >= 0;
  if (command.kind === "reset") {
    const scope = command.saveScope;
    return Object.keys(command).sort().join() === "clearRuntimeSaves,kind,saveScope,schemaRevision,seed" && typeof command.clearRuntimeSaves === "boolean"
      && typeof command.seed === "number" && Number.isSafeInteger(command.seed) && command.seed >= 0
      && !!scope && typeof scope === "object" && !Array.isArray(scope) && Object.keys(scope as object).sort().join() === "id,revision"
      && text((scope as Record<string, unknown>).id) && text((scope as Record<string, unknown>).revision);
  }
  if (command.kind === "setValues") {
    if (Object.keys(command).sort().join() !== "changes,kind,schemaRevision" || !Array.isArray(command.changes) || command.changes.length < 1 || command.changes.length > 32) return false;
    const ids = new Set<string>();
    return command.changes.every(change => {
      if (!change || typeof change !== "object" || Array.isArray(change) || Object.keys(change).sort().join() !== "id,value") return false;
      const item = change as Record<string, unknown>;
      return text(item.id) && !ids.has(item.id) && ids.add(item.id) && typeof item.value === "number" && Number.isFinite(item.value);
    });
  }
  return false;
}
function validRecording(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const recording = value as Record<string, unknown>;
  if (Object.keys(recording).sort().join() !== "complete,durationMs,events,schemaVersion" || recording.schemaVersion !== 1 || recording.complete !== true
    || typeof recording.durationMs !== "number" || !Number.isInteger(recording.durationMs) || recording.durationMs < 0 || recording.durationMs > 20_000
    || !Array.isArray(recording.events) || recording.events.length > 10_000) return false;
  return recording.events.every(event => event && typeof event === "object" && !Array.isArray(event) && typeof (event as Record<string, unknown>).kind === "string");
}
function validTelemetry(value: unknown, runId: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const root = value as Record<string, unknown>, host = root.host, renderer = root.renderer;
  if (root.runId !== runId || !host || typeof host !== "object" || !renderer || typeof renderer !== "object") return false;
  const h = host as Record<string, unknown>, r = renderer as Record<string, unknown>;
  return Number.isSafeInteger(h.physicalBytes) && Number.isSafeInteger(h.admissionBytes) && Number.isSafeInteger(h.stopBytes)
    && typeof h.pressure === "string" && ["normal", "warning", "critical", "unknown"].includes(h.pressure)
    && typeof r.supported === "boolean" && [r.cpuPercent, r.heapBytes, r.pid].every(item => item === null || (typeof item === "number" && Number.isFinite(item)));
}

/** The frame receives public status only; native address and attachment are host-owned. */
export function registerGamePreviewBridge(options: Options): () => void {
  const native = options.native ?? gamePreviewNative;
  const supported = (identity: PluginMachineBridgeIdentity) => native.supported() && options.isLocal(identity);
  const disposers: (() => void)[] = [];
  if (options.phone) disposers.push(registerGamePhoneBridge({...options.phone,supported}));
  if (options.evidenceScope) disposers.push(registerGamePreviewEvidenceBridge({
    scopeFor: identity => supported(identity) ? options.evidenceScope!(identity) : undefined, native,
    capture: options.capture ?? (async runId => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_capture", { runId }); }),
    ...(options.prepareEvidence ? { prepare: options.prepareEvidence } : {}),
  }));
  disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, "host.capabilities", {
    handler: (params, identity, context) => {
      paramsFor("host.capabilities", params);
      let evidence = false;
      try { evidence = supported(identity) && context.canWrite && !!options.evidenceScope && options.evidenceScope(identity) !== undefined; } catch { /* Storage unavailable is a capability, not a silent identity reset. */ }
      return { native: supported(identity), canWrite: context.canWrite, evidence, phone: supported(identity) && context.canWrite && !!options.phone,
        evidenceReason: evidence ? undefined : "Local evidence custody or storage is unavailable in this profile.",
        reason: !supported(identity) ? "Game Preview requires a direct connection to this Mac's desktop." : !context.canWrite ? "Only the local machine owner can play a build." : undefined };
    },
  }));
  for (const method of ["inspect", "run.start", "run.poll", "run.stop", "game.observe", "game.capture", "game.input", "game.telemetry", "game.controls", "game.control", "game.record.start", "game.record.stop", "game.record.replay", "game.source.prepare", "game.source.save"]) {
    disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, method, {
      requiresWrite: true,
      handler: async (params, identity, context) => {
        const payload = paramsFor(method, params), frame = gamePreviewFrame(identity);
        if (!frame) throw new Error("This preview tab is no longer available");
        if (!supported(identity)) throw new Error("Game Preview requires the local Mac desktop");
        if (!["inspect", "run.start"].includes(method) && payload.runId !== frame.runId) throw new Error("This preview belongs to another tab");
        const cleanupRunId = frame.runId;
        const reservation = method === "run.start" ? frame.reserveStart() : undefined;
        if (method === "run.start" && !reservation) throw new Error("Stop the current game before starting another build");
        context.registerCleanup(() => {
          // A start has no run owner until its daemon reply arrives. Closing that request must not
          // revoke a different proof player that may adopt the same native surface meanwhile.
          reservation?.release();
          if (method !== "run.start" && frame.runId === cleanupRunId) frame.revoke();
        });
        const runtime = requirePluginHostRuntime();
        const startEligible = method === "run.start" ? frame.startEligibility() : () => true;
        const current = () => gamePreviewFrame(identity) === frame && supported(identity) && pluginHostRuntime() === runtime
          && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId) && startEligible();
        if (!current()) { reservation?.release(); throw new Error("The preview context changed"); }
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
          } else if (method === "game.telemetry") {
            const telemetry = options.telemetry ?? native.telemetry;
            if (!telemetry) throw new Error("Native telemetry is unavailable");
            answer = await telemetry(runId);
            if (!validTelemetry(answer, runId)) throw new Error("Invalid native telemetry");
          } else if (method === "game.controls") {
            if (!options.controls) throw new Error("Live controls are unavailable");
            answer = await options.controls(runId);
          } else if (method === "game.control") {
            if (!options.control) throw new Error("Live controls are unavailable");
            answer = await options.control(runId, payload.command);
          } else if (method === "game.record.start") {
            if (!options.recordStart) throw new Error("Game recording is unavailable");
            answer = await options.recordStart(runId);
          } else if (method === "game.record.stop") {
            if (!options.recordStop) throw new Error("Game recording is unavailable");
            answer = await options.recordStop(runId);
          } else if (method === "game.record.replay") {
            if (!options.recordReplay) throw new Error("Game recording is unavailable");
            answer = await options.recordReplay(runId, payload.recording);
          } else if (method === "game.source.prepare") {
            if (!options.sourcePrepare) throw new Error("Game source editing is unavailable");
            answer = await options.sourcePrepare(runId);
          } else if (method === "game.source.save") {
            if (!options.sourceSave) throw new Error("Game source editing is unavailable");
            answer = await options.sourceSave(runId, payload.token as string);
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
          return method === "game.telemetry" ? answer : { ok: true, value: answer };
        }
        if (method === "run.stop") frame.nativeCalls.invalidate();
        try {
          const answer = await runtime.call(identity, method, payload) as { ok?: boolean; value?: {run?: {id?: string; state?: string; capture?: {revision?: unknown; directory?: unknown; entry?: unknown}}} };
          const run = answer?.ok === true ? answer.value?.run : undefined;
          if (!current() || reservation && !reservation.valid()) {
            if (method === "run.start" && run && text(run.id)) await runtime.call(identity, "run.stop", {runId: run.id});
            throw new Error("The preview context changed");
          }
          if (run && text(run.id)) {
            if (method === "run.start") {
              const capture = run.capture;
              // Older local daemons did not return capture metadata. Keep those ordinary runs
              // playable while still refusing an explicit malformed/null capture record; current
              // daemons always include the frozen revision and take the stricter path below.
              if (capture !== undefined) {
                const revision = capture && typeof capture === "object" ? capture.revision : undefined;
                const directory = capture && typeof capture === "object" ? capture.directory : undefined;
                const entry = capture && typeof capture === "object" ? capture.entry : undefined;
                if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)
                  || !text(directory) || !text(entry) || entry.startsWith("/") || entry.includes("\\")
                  || entry.includes(":") || entry.split("/").some(part => !part || part === "." || part === "..")) {
                  await runtime.call(identity, "run.stop", {runId: run.id});
                  throw new Error("The preview did not return a valid captured revision");
                }
                frame.bind(run.id, native, current, runId => runtime.call(identity, "run.stop", {runId}));
                frame.captureBinding = Object.freeze({runId: run.id, revision, directory, entry, startedAt: performance.now()});
              } else {
                frame.bind(run.id, native, current, runId => runtime.call(identity, "run.stop", {runId}));
              }
            }
            else if (run.id !== frame.runId || payload.runId !== frame.runId) throw new Error("Preview returned another run's status");
            if (method === "run.poll" && frame.captureBinding && (run.capture?.revision !== frame.captureBinding.revision
              || run.capture?.entry !== frame.captureBinding.entry || run.capture?.directory !== frame.captureBinding.directory)) {
              frame.stopAndDetach();
              throw new Error("The preview captured revision changed");
            }
            if (run.state !== "running") frame.finish();
            if (frame.failure) return {...answer, value: {...answer.value, native: "detached", nativeError: frame.failure}};
            return {...answer, value: {...answer.value, native: frame.nativeAttached ? "attached" : frame.nativeActive ? "attaching" : "detached"}};
          }
          return answer;
        } finally { reservation?.release(); }
      },
    }));
  }
  type PaceState = { measurementId: string; generation: number; runtime: PluginHostRuntime; cancelled: boolean };
  const pace = new Map<string, PaceState>();
  const paceStarting = new Set<string>();
  const paceId = (identity: PluginMachineBridgeIdentity) => `${identity.instanceId}\u0000${identity.machineId}\u0000${identity.sessionId ?? ""}`;
  const measurement = (value: unknown): { id: string; state?: string } | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const root = value as Record<string, unknown>, body = root.value;
    if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
    const item = (body as Record<string, unknown>).measurement;
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const result = item as Record<string, unknown>;
    return typeof result.id === "string" && result.id.length > 0 && result.id.length <= 128 && (result.state === undefined || typeof result.state === "string")
      ? { id: result.id, state: result.state as string | undefined } : undefined;
  };
  disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, "pace.inspect", {
    requiresWrite: true,
    handler: async (raw, identity) => {
      const params = paramsFor("pace.inspect", raw), runtime = requirePluginHostRuntime();
      return await runtime.call(identity, "pace.inspect", { directory: params.directory });
    },
  }));
  disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, "pace.start", {
    requiresWrite: true,
    handler: async (raw, identity, context) => {
      const params = paramsFor("pace.start", raw), id = paceId(identity), runtime = requirePluginHostRuntime();
      if (paceStarting.has(id) || pace.has(id)) throw new Error("A pacing measurement is already active");
      if (!options.confirmPacing) throw new Error("Pacing confirmation is unavailable");
      paceStarting.add(id);
      let cancelled = false, measurementId: string | undefined;
      const cancel = () => {
        cancelled = true;
        if (measurementId) void runtime.call(identity, "pace.cancel", { measurementId }).catch(() => undefined);
      };
      context.registerCleanup(cancel);
      try {
        const answeredAt = Date.now(), accepted = await options.confirmPacing(params.directory as string, params.revision as string);
        if (Date.now() - answeredAt > 30_000 || cancelled || !accepted || !runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) throw new Error("Pacing start was cancelled");
        const answer = await runtime.call(identity, "pace.start", { directory: params.directory, revision: params.revision });
        const found = measurement(answer);
        if (cancelled || !found) { if (found) await runtime.call(identity, "pace.cancel", { measurementId: found.id }).catch(() => undefined); throw new Error("Pacing start was cancelled"); }
        measurementId = found.id;
        pace.set(id, { measurementId: found.id, generation: 0, runtime, cancelled: false });
        return answer;
      } finally { paceStarting.delete(id); }
    },
  }));
  disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, "pace.poll", {
    requiresWrite: true,
    handler: async (raw, identity) => {
      const params = paramsFor("pace.poll", raw), id = paceId(identity), state = pace.get(id);
      if (!state || params.measurementId !== state.measurementId || state.cancelled) throw new Error("Unknown pacing measurement");
      const generation = state.generation;
      try {
        const answer = await state.runtime.call(identity, "pace.poll", { measurementId: params.measurementId });
        const latest = pace.get(id);
        if (latest !== state || latest.generation !== generation || state.cancelled) throw new Error("The pacing measurement changed");
        if (!answer || typeof answer !== "object" || (answer as {ok?: unknown}).ok !== true) throw new Error("Pacing poll failed");
        const found = measurement(answer);
        if (!found) throw new Error("Invalid pacing measurement");
        if (["completed", "failed", "cancelled", "stopped"].includes(found.state ?? "")) { state.generation++; pace.delete(id); }
        return answer;
      } catch (error) {
        if (pace.get(id) === state) { state.generation++; pace.delete(id); await state.runtime.call(identity, "pace.cancel", { measurementId: state.measurementId }).catch(() => undefined); }
        throw error;
      }
    },
  }));
  disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, "pace.cancel", {
    requiresWrite: true,
    handler: async (raw, identity) => {
      const params = paramsFor("pace.cancel", raw), id = paceId(identity), state = pace.get(id);
      if (!state || params.measurementId !== state.measurementId) throw new Error("Unknown pacing measurement");
      state.generation++; pace.delete(id);
      return await state.runtime.call(identity, "pace.cancel", { measurementId: params.measurementId });
    },
  }));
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
  return () => { for (const state of pace.values()) { state.cancelled = true; } pace.clear(); paceStarting.clear(); resetGamePreviewFrames(); for (const dispose of disposers) dispose(); };
}
