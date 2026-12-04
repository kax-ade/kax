import { evidenceSchemas, handleEvidenceMethod } from "./evidenceMethods.js";
import { NativeEvidenceSurface, type NativeSurfaceDeps } from "../evidence/nativeSurface.js";
import { EvidenceRepository } from "../evidence/storage.js";
import { EvidenceHistory } from "../evidence/history.js";
import { EvidenceError, evidenceScopeKey, type EvidenceScope } from "../evidence/schema.js";
import { LOCAL_CUSTODY_LABEL } from "../evidence/localCustody.js";
import { reviewEvidence } from "../evidence/review.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, gamePreviewFrame, type GamePreviewFrame } from "./gamePreviewNative.js";
import { requirePluginHostRuntime, pluginHostRuntime } from "./hostRuntime.js";
import type { GodotNativeApi } from "./godotPlayNative.js";
import type { EvidenceDraft } from "../evidence/controller.js";

export interface GameEvidenceOptions {
  scopeFor(identity: PluginMachineBridgeIdentity): EvidenceScope | undefined;
  native: GodotNativeApi;
  capture: NativeSurfaceDeps["capture"];
  prepare?(identity: PluginMachineBridgeIdentity, draft: EvidenceDraft, current: () => boolean): Promise<unknown>;
}
/** Separate namespace from generic sends. None of these methods can dispatch an agent turn. */
export function registerGamePreviewEvidenceBridge(options: GameEvidenceOptions): () => void {
  const repository = new EvidenceRepository(), history = new EvidenceHistory();
  const surfaces = new Map<GamePreviewFrame, NativeEvidenceSurface>();
  const disposers: (() => void)[] = [];
  const surfaceFor = (identity: PluginMachineBridgeIdentity) => {
    const frame = gamePreviewFrame(identity), runtime = requirePluginHostRuntime();
    if (!frame) throw new EvidenceError("revoked", "This preview tab is no longer available");
    const access = () => {
      if (gamePreviewFrame(identity) !== frame || pluginHostRuntime() !== runtime || !runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) return undefined;
      try { const scope = options.scopeFor(identity); return scope ? { scope, generation: frame.frameGeneration } : undefined; } catch { return undefined; }
    };
    const initial = access();
    if (!initial) throw new EvidenceError("unavailable", "Local evidence custody or workspace authorization is unavailable");
    const current = () => { const now = access(); return !!now && now.generation === initial.generation && evidenceScopeKey(now.scope) === evidenceScopeKey(initial.scope); };
    let surface = surfaces.get(frame);
    if (!surface) {
      surface = new NativeEvidenceSurface({ pluginId: GAME_PREVIEW_ID, contributionId: GAME_PREVIEW_EDITOR,
        ...(identity.sessionId ? { sessionId: identity.sessionId } : {}), surfaceId: frame.frameGeneration, access,
        binding: () => frame.nativeAttached && frame.nativeActive && !frame.failure && frame.captureBinding
          ? { ...frame.captureBinding, calls: frame.nativeCalls } : undefined,
        capture: options.capture,
        async stop(runId) {
          if (!current() || frame.runId !== runId) throw new EvidenceError("revoked", "The game context changed");
          const answer = await runtime.call(identity, "run.stop", { runId }) as { ok?: boolean; value?: { run?: { id?: string; state?: string } } };
          if (!current() || frame.runId !== runId) throw new EvidenceError("revoked", "The game context changed");
          if (!answer?.ok || answer.value?.run?.id !== runId || answer.value.run.state !== "stopped") throw new EvidenceError("unavailable", "The daemon has not confirmed that this game stopped");
          frame.finish();
          await options.native.detach(runId);
          if (!current() || frame.runId !== runId) throw new EvidenceError("revoked", "The game context changed");
        },
        confirmStop: () => reviewEvidence({ title: "Stop this game to comment?", description: "Commenting captures this game and stops its run. Live game state is discarded. Playing again starts a new run. Cancel leaves this run alive.",
          confirmLabel: "Capture and stop", pluginId: GAME_PREVIEW_ID, workspace: initial.scope.workspace, evidence: [], current }),
        reviewRecovery: loaded => reviewEvidence({ title: "Reopen saved evidence", description: "These are historical captured pixels. Reopening does not recreate the game or its old state.",
          confirmLabel: "Reopen evidence", pluginId: GAME_PREVIEW_ID, workspace: initial.scope.workspace, text: loaded.document.text, evidence: loaded.evidence, current }),
        repository, history,
      });
      surfaces.set(frame, surface);
    }
    return { frame, surface, current, scope: initial.scope };
  };
  for (const method of Object.keys(evidenceSchemas) as (keyof typeof evidenceSchemas)[]) {
    disposers.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, method, {
      requiresWrite: true,
      async handler(params, identity, context) {
        try {
          const payload = evidenceSchemas[method].parse(params);
          const { frame, surface, current, scope } = surfaceFor(identity);
          context.registerCleanup(frame.revoke);
          const binary = (evidence: Awaited<ReturnType<NativeEvidenceSurface["capture"]>>, extra: Record<string, unknown> = {}) =>
            pluginBridgeBinaryResult(evidence.copyBytes(), { receipt: evidence.receipt, custody: LOCAL_CUSTODY_LABEL, ...extra });
          if (method === "evidence.capture") return binary(await surface.capture());
          if (method === "evidence.film") return binary(await surface.film((payload as { id: string }).id));
          if (method === "evidence.comment" || method === "evidence.retryStop") {
            const result = method === "evidence.comment" ? await surface.comment() : await surface.retryStop();
            if (!("evidence" in result) || !result.evidence) return { ok: true, value: { cancelled: true } };
            return binary(result.evidence, { stopped: result.stopped, ...("problem" in result && result.problem ? { problem: result.problem } : {}) });
          }
          if (method === "evidence.history") {
            const enabled = (payload as { enabled?: boolean }).enabled;
            if (enabled !== undefined) surface.record(enabled);
            return { ok: true, value: surface.history() };
          }
          return await handleEvidenceMethod(method, payload, identity, { surface, current, scope, repository, prepare: options.prepare });
        } catch (error) {
          if (error instanceof EvidenceError) return { ok: false, error: { code: error.code, message: error.message } };
          throw error;
        }
      },
    }));
  }
  const timer = setInterval(() => {
    for (const [frame, surface] of surfaces) {
      if (frame.disposed || frame.revoked) { surface.clear(); surfaces.delete(frame); continue; }
      void surface.sample().catch(() => { surface.clear(); });
    }
  }, 16);
  return () => { clearInterval(timer); for (const surface of surfaces.values()) surface.clear(); surfaces.clear(); history.clear(); void repository.close(); for (const dispose of disposers) dispose(); };
}
