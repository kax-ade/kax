import {parseProofReport,verifyProofReport,verifyProofFrame,type ProofReport,type ProofFrame} from "@cadre/game-build-plugin/proof-model";
import { nativeRunId, parseNativeReport, verifyNativeReport, parseNativeRuns, type NativeObservation } from "@cadre/game-build-plugin/native-board";
import type { PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import type { PluginIdentity } from "./pluginClient.js";
import type { SessionState } from "../store/store.js";
import { selectLocalMachineId, selectViewerUserId } from "../store/context.js";
type State = Pick<SessionState, "active" | "connection" | "contexts" | "servers" | "userId" | "projects">;
export function nativeBuildValue(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid native build service result.");
  const result = raw as { ok?: unknown; value?: unknown; error?: { message?: unknown } };
  if (result.ok !== true) throw new Error(typeof result.error?.message === "string" ? result.error.message.slice(0, 2000) : "Native build service refused the read.");
  return result.value;
}
export interface NativeBuildReader {
  getState(): State;
  current(identity: PluginMachineBridgeIdentity): boolean;
  watch(listener: () => void): () => void;
  contributionEnabled(machine: string): boolean;
  call(identity: PluginIdentity, method: "run.list" | "run.report" | "proof.read" | "proof.frame", params: unknown): Promise<unknown>;
}
/** Fixed read-only service target. The saved project is a request, never owner/root authority. */
export async function observeNativeBuild(deps: NativeBuildReader, identity: PluginMachineBridgeIdentity, project: string, selected?: string): Promise<NativeObservation> {
  const owner = selectViewerUserId(deps.getState()), runId = selected === undefined ? undefined : nativeRunId(selected);
  let invalidated = false;
  const current = () => {
    const state = deps.getState();
    return identity.pluginId === "cadre.game-build" && identity.contributionId === "cadre.game-build.editor"
      && identity.contextId === "local" && state.active.contextId === "local" && state.connection === "connected"
      && selectLocalMachineId(state) === identity.machineId && selectViewerUserId(state) === owner
      && [...state.projects.values()].some(row => row.machineId === identity.machineId && row.path === project)
      && deps.current(identity) && deps.contributionEnabled(identity.machineId);
  };
  const assertCurrent = () => { if (invalidated || !current()) throw new Error("Native build observations require the same connected local owner and registered project. Reopen Builds after reconnecting."); };
  assertCurrent();
  const off = deps.watch(() => { if (!current()) invalidated = true; });
  const target: PluginIdentity = { pluginId: "cadre.game-build", contributionId: "cadre.game-build.execution-service", contextId: "local", machineId: identity.machineId, workspacePath: project };
  try {
    assertCurrent();
    const runs = parseNativeRuns(nativeBuildValue(await deps.call(target, "run.list", {}))); assertCurrent();
    // Absence from the earlier complete list is not substituted with another run or treated as deletion.
    let report: NativeObservation["report"], error: string | undefined;
    if (runId) {
      try { const candidate = parseNativeReport(nativeBuildValue(await deps.call(target, "run.report", { id: runId })), runId); await verifyNativeReport(candidate); report = candidate; }
      catch (failure) { error = `Selected native run unavailable: ${failure instanceof Error ? failure.message.slice(0, 1000) : "read failed"}`; }
    }
    let proofs: ProofReport | undefined, proofFrames: ProofFrame[] | undefined, proofError: string | undefined;
    if (report && runId) {
      try {
        const proof = parseProofReport(nativeBuildValue(await deps.call(target, "proof.read", {id: runId})), runId); await verifyProofReport(proof); assertCurrent();
        if (proof.revision !== report.record.revision) throw new Error("Build changed while reading capture evidence; refresh.");
        const frames: ProofFrame[] = [];
        for (const worker of proof.workers.slice(0,8)) {
          try { const raw = nativeBuildValue(await deps.call(target,"proof.frame",{id:runId,taskId:worker.taskId,receiptId:worker.receiptId,frameId:worker.frameId})); frames.push(await verifyProofFrame(raw,worker.receiptId,worker.frameId)); }
          catch { /* A settled task has no current image; never keep a historical frame as live. */ }
          assertCurrent();
        }
        proofs = proof; proofFrames = frames;
      } catch (error) { proofError = error instanceof Error ? error.message.slice(0,1000) : "Native capture evidence unavailable."; }
    }
    assertCurrent();
    if (report && (report.record.owner !== owner || report.record.machineId !== identity.machineId)) throw new Error("The native report belongs to another owner or machine.");
    return { observedAt: new Date().toISOString(), complete: true, runs, ...(runId ? { selectedRunId: runId, ...(report ? { report, ...(proofs ? {proofs,proofFrames} : {}), ...(proofError ? {proofError} : {}) } : {}), ...(error ? { error } : {}) } : {}) };
  } finally { off(); }
}
