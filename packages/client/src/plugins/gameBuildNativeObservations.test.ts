import { describe, expect, it, vi } from "vitest";
import {webcrypto} from "node:crypto";
import {report as proofReport,png,digest,frameId} from "../../../../plugins/game-build/proof-fixture.js";
import { createSessionStore } from "../store/store.js";
import type { ProjectInfo } from "@cadre/protocol";
import { sampleNativeReport } from "../scenarios/gameBuildNativeReportFixture.js";
import { observeNativeBuild, type NativeBuildReader } from "./gameBuildNativeObservations.js";
const runId = "11111111-1111-4111-8111-111111111111";
const identity = { pluginId: "cadre.game-build", contributionId: "cadre.game-build.editor", contextId: "local", machineId: "machine-studio", instanceId: "frame" };
function fixture() {
  const store = createSessionStore(), state = store.getState(), local = state.contexts.get("local")!;
  const machines = new Map([[identity.machineId, { machineId: identity.machineId, name: "Mac", online: true, lastSeenAt: "2026-11-08T00:00:00Z", capabilities: ["codex" as const] }]]);
  store.setState({ connection: "connected", userId: "fixture-owner", contexts: new Map([["local", { ...local, machines }]]), machines,
    projects: new Map([["project", { projectId: "project", machineId: identity.machineId, name: "Game", path: "/games/a" } as ProjectInfo]]) });
  const calls: { identity: unknown; method: string; params: unknown }[] = [];
  let enabled = true;
  const deps: NativeBuildReader = { getState: store.getState, current: () => true, watch: listener => store.subscribe(listener), contributionEnabled: () => enabled,
    call: async (target, method, params) => { calls.push({ identity: target, method, params }); return { ok: true, value: [] }; } };
  return { store, deps, calls, disable: () => { enabled = false; store.setState({ connection: "connected" }); } };
}
describe("fixed native build observation reader", () => {
  it("reads the daemon's actual service result envelope", async () => {
    const { deps } = fixture();
    deps.call = async (_target, method) => ({ ok: true, value: method === "run.list" ? [] : sampleNativeReport() });
    const result = await observeNativeBuild(deps, identity, "/games/a", runId);
    expect(result.report?.record.id).toBe(runId); expect(result.error).toBeUndefined();
  });
  it("uses only the fixed read-only service at a registered local project", async () => {
    const { deps, calls } = fixture();
    const answer = await observeNativeBuild(deps, identity, "/games/a");
    expect(answer.complete).toBe(true); expect(answer.runs).toEqual([]);
    expect(calls).toEqual([{ identity: { pluginId: "cadre.game-build", contributionId: "cadre.game-build.execution-service", contextId: "local", machineId: identity.machineId, workspacePath: "/games/a" }, method: "run.list", params: {} }]);
  });
  it("does not let saved metadata select an unregistered project, foreign context or contribution", async () => {
    for (const [target, project] of [[identity, "/unregistered"], [{ ...identity, contextId: "relay" }, "/games/a"], [{ ...identity, contributionId: "untrusted.editor" }, "/games/a"]] as const) {
      const { deps, calls } = fixture(); await expect(observeNativeBuild(deps, target, project)).rejects.toThrow(/local owner/); expect(calls).toEqual([]);
    }
  });
  it("reads the exact selected run even when absent from the earlier list, preserving explicit unavailable", async () => {
    const { deps, calls } = fixture();
    deps.call = async (target, method, params) => { calls.push({ identity: target, method, params }); if (method === "run.list") return { ok: true, value: [] }; throw new Error("missing retained run"); };
    const result = await observeNativeBuild(deps, identity, "/games/a", runId);
    expect(result.selectedRunId).toBe(runId); expect(result.report).toBeUndefined(); expect(result.error).toContain("missing retained run");
    expect(calls.map(c => c.method)).toEqual(["run.list", "run.report"]); expect(calls[1]!.params).toEqual({ id: runId });
  });
  it("latches reconnect/account/project/plugin invalidation even if identity returns before the reply", async () => {
    for (const change of ["connection", "account", "project", "plugin"] as const) {
      const { deps, store, disable } = fixture(); let release!: (value: unknown) => void;
      deps.call = () => new Promise(resolve => { release = resolve; });
      const pending = observeNativeBuild(deps, identity, "/games/a");
      const original = store.getState();
      if (change === "connection") { store.setState({ connection: "reconnecting" }); store.setState({ connection: "connected" }); }
      if (change === "account") { store.setState({ userId: "other" }); store.setState({ userId: original.userId }); }
      if (change === "project") { store.setState({ projects: new Map() }); store.setState({ projects: original.projects }); }
      if (change === "plugin") disable();
      release({ ok: true, value: [] }); await expect(pending).rejects.toThrow(/Reopen Builds/);
    }
  });
  it("accepts a complete selected report only after checking its frozen definition hashes", async () => {
    const { deps } = fixture(); deps.call = async (_target, method) => ({ ok: true, value: method === "run.list" ? [] : sampleNativeReport() });
    const result = await observeNativeBuild(deps, identity, "/games/a", runId);
    expect(result.report?.record.id).toBe(runId); expect(result.error).toBeUndefined();
    deps.call = async (_target, method) => { if (method === "run.list") return { ok: true, value: [] }; const report = sampleNativeReport(); report.record.request.checks[0]!.program = "/forged/check"; return { ok: true, value: report }; };
    const rejected = await observeNativeBuild(deps, identity, "/games/a", runId);
    expect(rejected.report).toBeUndefined(); expect(rejected.error).toContain("frozen request");
  });
  it("rejects selected reports from a foreign owner/machine and preserves malformed-read errors", async () => {
    for (const key of ["owner", "machineId"] as const) {
      const { deps } = fixture(), report = sampleNativeReport(); report.record[key] = "foreign";
      deps.call = async (_target, method) => ({ ok: true, value: method === "run.list" ? [] : report });
      await expect(observeNativeBuild(deps, identity, "/games/a", runId)).rejects.toThrow(/another owner or machine/);
    }
    const { deps } = fixture(); deps.call = async (_target, method) => ({ ok: true, value: method === "run.list" ? [] : { source: "external" } });
    const result = await observeNativeBuild(deps, identity, "/games/a", runId);
    expect(result.report).toBeUndefined(); expect(result.error).toContain("Selected native run unavailable");
  });
  it("joins native appraisals and rereads each worker frame without retaining stale images", async () => {
    vi.stubGlobal("crypto",webcrypto);
    try {
      const {deps,calls}=fixture(), proof=proofReport();proof.revision=sampleNativeReport().record.revision;
      proof.captures[0]!.state="running";
      const worker={taskId:"33333333-3333-4333-8333-333333333333",receiptId:runId,frameId,sourceSha256:"b".repeat(64)};
      const value={...proof,workers:[worker]};let frameAvailable=true;
      deps.call=async(target,method,params)=>{calls.push({identity:target,method,params});if(method==="proof.frame"&&!frameAvailable)throw new Error("task settled");return {ok:true,value:method==="run.list"?[]:method==="run.report"?sampleNativeReport():method==="proof.read"?value:{receiptId:runId,frameId,sha256:digest,png}};};
      const first=await observeNativeBuild(deps,identity,"/games/a",runId);
      expect(first.proofs?.judgments).toHaveLength(1);expect(first.proofFrames).toHaveLength(1);
      expect(calls.at(-1)?.params).toEqual({id:runId,taskId:worker.taskId,receiptId:runId,frameId});
      frameAvailable=false;
      const next=await observeNativeBuild(deps,identity,"/games/a",runId);
      expect(next.proofFrames).toEqual([]);
      value.revision++;
      const changed=await observeNativeBuild(deps,identity,"/games/a",runId);
      expect(changed.proofs).toBeUndefined();expect(changed.proofError).toContain("Build changed");
    } finally {vi.unstubAllGlobals();}
  });
  it("denies an unavailable contribution before requesting native state", async () => {
    const { deps, calls, disable } = fixture(); disable(); await expect(observeNativeBuild(deps, identity, "/games/a")).rejects.toThrow(/local owner/); expect(calls).toEqual([]);
  });
});
