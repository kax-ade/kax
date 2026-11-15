import { registerGamePreviewEvidenceBridge } from "./gamePreviewEvidenceBridge.js";
import { registerGamePhoneBridge, type GamePhoneOptions } from "./gamePhoneBridge.js";
import type { EvidenceScope } from "../evidence/schema.js";
import type { EvidenceDraft } from "../evidence/controller.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime, pluginHostRuntime } from "./hostRuntime.js";
import { GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, gamePreviewFrame, gamePreviewNative, resetGamePreviewFrames, type GamePreviewFrame } from "./gamePreviewNative.js";
import { registerGamePreviewBuildBridge, type GamePreviewBuildOptions } from "./gamePreviewBuildBridge.js";
import type { Run } from "@cadre/game-preview-plugin/contract";

type Options = GamePreviewBuildOptions & {
  phone?: Omit<GamePhoneOptions,"supported">;
  evidenceScope?(identity: PluginMachineBridgeIdentity): EvidenceScope | undefined;
  prepareEvidence?(identity: PluginMachineBridgeIdentity, draft: EvidenceDraft, current: () => boolean): Promise<unknown>;
  observe?(runId: string): Promise<unknown>; capture?(runId: string): Promise<unknown>;
  telemetry?(runId: string): Promise<unknown>;
  controls?(runId: string): Promise<unknown>; control?(runId: string, command: Record<string, unknown>): Promise<unknown>;
  sourcePrepare?(runId: string): Promise<unknown>; sourceSave?(runId: string, token: string): Promise<unknown>;
  input?(runId: string, actions: unknown[]): Promise<unknown>;
  recordStart?(runId: string): Promise<unknown>; recordStop?(runId: string): Promise<unknown>;
  recordReplay?(runId: string, recording: unknown): Promise<unknown>;
  confirmPacing?(directory: string, revision: string): Promise<boolean> };
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0");
function validTelemetry(value: unknown, runId: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const root = value as Record<string, unknown>, host = root.host, renderer = root.renderer;
  if (root.runId !== runId || typeof root.loaded !== "boolean" || typeof root.created !== "boolean"
    || !host || typeof host !== "object" || Array.isArray(host) || !renderer || typeof renderer !== "object" || Array.isArray(renderer)) return false;
  const h = host as Record<string, unknown>, r = renderer as Record<string, unknown>;
  return Number.isSafeInteger(h.physicalBytes) && (h.physicalBytes as number) >= 0
    && [h.admissionBytes, h.stopBytes].every(n => Number.isSafeInteger(n) && (n as number) > 0)
    && ["normal", "admission", "stop"].includes(h.pressure as string)
    && r.supported === false && r.cpuPercent === null && r.heapBytes === null && r.pid === null
    && typeof r.reason === "string" && r.reason.length <= 256
    && (root.guard === null || (typeof root.guard === "object" && !Array.isArray(root.guard)
      && Object.values(root.guard as Record<string, unknown>).every(n => Number.isInteger(n) || typeof n === "boolean")));
}
function paramsFor(method: string, value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value)) throw new Error("Invalid game preview parameters");
  const params = value as Record<string, unknown>;
  const keys = method === "pace.inspect" ? ["directory"] : method === "pace.start" ? ["directory", "revision"] : method.startsWith("pace.") ? ["measurementId"] : ["inspect", "run.start"].includes(method) ? ["directory", "entry"] : method === "host.capabilities" ? [] : method === "game.input" ? ["runId", "actions"] : method === "game.control" ? ["runId", "command"] : method === "game.source.save" ? ["runId", "token"] : method === "game.record.replay" ? ["runId", "recording"] : ["runId"];
  if (Object.keys(params).some(key => !keys.includes(key)) || keys.some(key => !["actions", "command", "recording"].includes(key) && !text(params[key]))) throw new Error("Invalid game preview parameters");
  if (method === "pace.start" && !/^[a-f0-9]{64}$/.test(params.revision as string)) throw new Error("Invalid pacing revision");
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
  if (method === "game.record.replay") validateRecording(params.recording);
  return params;
}

function validateRecording(value: unknown): void {
  const invalid = () => { throw new Error("Invalid input recording"); };
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const recording = value as Record<string, unknown>;
  if (Object.keys(recording).sort().join() !== "complete,durationMs,events,schemaVersion" || recording.schemaVersion !== 1
    || typeof recording.durationMs !== "number" || !Number.isInteger(recording.durationMs) || recording.durationMs < 0 || recording.durationMs > 10_000
    || typeof recording.complete !== "boolean" || !Array.isArray(recording.events) || recording.events.length < 1 || recording.events.length > 256) return invalid();
  let previous = 0;
  const keys = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Escape", "Space"]);
  for (const event of recording.events) {
    if (!event || typeof event !== "object" || Array.isArray(event)) return invalid();
    const item = event as Record<string, unknown>;
    if (item.kind === "key") {
      if (Object.keys(item).sort().join() !== "atMs,key,kind,pressed" || typeof item.atMs !== "number" || !Number.isInteger(item.atMs)
        || item.atMs < previous || item.atMs > recording.durationMs || typeof item.pressed !== "boolean"
        || typeof item.key !== "string" || !(keys.has(item.key) || /^[A-Za-z0-9]$/.test(item.key))) return invalid();
    } else if (item.kind === "pointer") {
      if (Object.keys(item).sort().join() !== "atMs,button,kind,phase,x,y" || typeof item.atMs !== "number" || !Number.isInteger(item.atMs)
        || item.atMs < previous || item.atMs > recording.durationMs || !["down", "up", "move"].includes(item.phase as string)
        || ![item.x, item.y].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1)
        || ![0, 1, 2].includes(item.button as number)) return invalid();
    } else return invalid();
    previous = item.atMs as number;
  }
  if (JSON.stringify(recording).length > 65_536) return invalid();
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
  const disposers: (() => void)[] = [];
  disposers.push(registerGamePreviewBuildBridge(options));
  if (options.phone) disposers.push(registerGamePhoneBridge({...options.phone,supported}));
  if (options.evidenceScope) disposers.push(registerGamePreviewEvidenceBridge({
    scopeFor: identity => supported(identity) ? options.evidenceScope!(identity) : undefined, native,
    capture: options.capture ?? (async runId => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_capture", { runId }); }),
    ...(options.prepareEvidence ? { prepare: options.prepareEvidence } : {}),
  }));
  const pacing = new Map<GamePreviewFrame, string>();
  const pacingStarts = new WeakSet<GamePreviewFrame>();
  const pacingEpoch = new WeakMap<GamePreviewFrame, number>();
  const pacingStops = new Map<GamePreviewFrame, () => void>();
  for (const method of ["pace.inspect", "pace.start", "pace.poll", "pace.cancel"]) {
    disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, method, {
      requiresWrite: true,
      handler: async (params, identity, context) => {
        const payload = paramsFor(method, params), frame = gamePreviewFrame(identity);
        if (!frame || !supported(identity)) throw new Error("Pacing requires the local Mac desktop");
        const runtime = requirePluginHostRuntime();
        const eligibility = frame.startEligibility();
        const confirmationDeadline = method === "pace.start" ? Date.now() + 90_000 : Infinity;
        let revoked = false;
        let ownedMeasurement: string | undefined;
        let ownedEpoch: number | undefined;
        const cleanup = () => {
          revoked = true;
          if (ownedMeasurement && pacing.get(frame) === ownedMeasurement && pacingEpoch.get(frame) === ownedEpoch) {
            pacingEpoch.set(frame, (ownedEpoch ?? 0) + 1);
            pacing.delete(frame); pacingStops.delete(frame);
            void runtime.call(identity, "pace.cancel", {measurementId:ownedMeasurement}).catch(() => undefined);
          }
        };
        context.registerCleanup(cleanup);
        const current = () => !revoked && Date.now() < confirmationDeadline && gamePreviewFrame(identity) === frame && supported(identity) && pluginHostRuntime() === runtime
          && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId) && eligibility();
        if (!current()) { cleanup(); throw new Error("The pacing context changed"); }
        if (["pace.poll", "pace.cancel"].includes(method) && payload.measurementId !== pacing.get(frame)) throw new Error("This measurement belongs to another tab");
        if (method === "pace.start" && (pacingStarts.has(frame) || pacing.has(frame))) throw new Error("Stop the current measurement first");
        if (method === "pace.start") { pacingStarts.add(frame); pacingEpoch.set(frame, (pacingEpoch.get(frame) ?? 0) + 1); }
        if (method === "pace.cancel") { pacingEpoch.set(frame, (pacingEpoch.get(frame) ?? 0) + 1); pacing.delete(frame); pacingStops.delete(frame); }
        const epoch = pacingEpoch.get(frame) ?? 0;
        const release = () => {
          if (pacing.get(frame) === payload.measurementId && (pacingEpoch.get(frame) ?? 0) === epoch) {
            pacing.delete(frame); pacingStops.delete(frame); pacingEpoch.set(frame, epoch + 1);
            void runtime.call(identity, "pace.cancel", {measurementId:payload.measurementId}).catch(() => undefined);
          }
        };
        try {
          if (method === "pace.start") {
            const confirm = options.confirmPacing ?? (async (directory: string, revision: string) => {
              const {getService, IDialogService} = await import("@codingame/monaco-vscode-api");
              const dialog = await getService(IDialogService);
              return (await dialog.confirm({type:"warning",message:"Run this project's Godot pacing bot?",
                detail:`Project: ${directory}\nCaptured revision: ${revision}\nExecutes project scripts and pace_bot.gd with your local owner access. A private copy is used, but this is not an OS sandbox. Three profiles, fixed seed 123, up to 600 simulated seconds each and 90 seconds total wall time. Output is game/bot-reported.`,
                primaryButton:"Run pacing bot"})).confirmed;
            });
            if (!await confirm(payload.directory as string, payload.revision as string)) throw new Error("Pacing cancelled");
            if (!current()) throw new Error("The pacing context changed");
          }
          const answer = await runtime.call(identity, method, payload) as {ok?: boolean; value?: {measurement?: {id?: string; state?: string}}};
          const measurement = answer?.ok === true ? answer.value?.measurement : undefined;
          if (!current() || (pacingEpoch.get(frame) ?? 0) !== epoch) {
            if (method === "pace.start" && text(measurement?.id)) await runtime.call(identity, "pace.cancel", {measurementId:measurement.id});
            throw new Error("The pacing context changed");
          }
          if (method === "pace.poll" && !measurement) release();
          if (measurement) {
            if (!text(measurement.id)) throw new Error("Invalid pacing measurement");
            if (method !== "pace.start" && measurement.id !== payload.measurementId) throw new Error("Pacing returned another measurement");
            if (measurement.state === "measuring" && method !== "pace.cancel") { ownedMeasurement = measurement.id; ownedEpoch = epoch; pacing.set(frame, measurement.id); pacingStops.set(frame, cleanup); }
            else { pacing.delete(frame); pacingStops.delete(frame); pacingEpoch.set(frame, epoch + 1); }
          }
          return answer;
        } catch (error) { if (method === "pace.poll") release(); throw error; }
        finally { if (method === "pace.start") pacingStarts.delete(frame); }
      },
    }));
  }
  disposers.push(() => { for (const stop of [...pacingStops.values()]) stop(); pacing.clear(); pacingStops.clear(); });
  disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, "host.capabilities", {
    handler: (params, identity, context) => {
      paramsFor("host.capabilities", params);
      let evidence = false;
      try { evidence = supported(identity) && context.canWrite && !!options.evidenceScope && options.evidenceScope(identity) !== undefined; } catch { /* Storage availability is reported as a capability. */ }
      return { receiptHandoff: true, native: supported(identity), canWrite: context.canWrite, evidence, phone: supported(identity) && context.canWrite && !!options.phone,
        evidenceReason: evidence ? undefined : "Local evidence custody or storage is unavailable in this profile.",
        reason: !supported(identity) ? "Game Preview requires a direct connection to this Mac's desktop." : !context.canWrite ? "Only the local machine owner can play a build." : undefined };
    },
  }));
  for (const method of ["inspect", "run.start", "run.poll", "run.stop", "game.observe", "game.capture", "game.telemetry", "game.input", "game.record.start", "game.record.stop", "game.record.replay", "game.controls", "game.control", "game.source.prepare", "game.source.save"]) {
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
          } else if (method === "game.telemetry") {
            const telemetry = options.telemetry ?? (async (id: string) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_telemetry", { runId: id }); });
            answer = await telemetry(runId);
            if (!validTelemetry(answer, runId)) throw new Error("Invalid game preview telemetry");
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
          } else if (method === "game.record.start") {
            const start = options.recordStart ?? (async (id: string) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_record_start", {runId:id}); });
            answer = await start(runId);
          } else if (method === "game.record.stop") {
            const stop = options.recordStop ?? (async (id: string) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_record_stop", {runId:id}); });
            answer = await stop(runId);
          } else if (method === "game.record.replay") {
            const replay = options.recordReplay ?? (async (id: string, recording: unknown) => { const { invoke } = await import("@tauri-apps/api/core"); return invoke("game_preview_record_replay", {runId:id,recording}); });
            answer = await replay(runId,payload.recording);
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
