import { registerGameBuildExecutionBridge } from "../plugins/gameBuildExecutionBridge.js";
import { pluginHostRuntime, setPluginHostRuntime } from "../plugins/hostRuntime.js";
import type { Run } from "@cadre/game-build-plugin/execution-model";
let installed = false;
/** Product frame and host permissions with explicit daemon reply doubles; no native build runs. */
export function installGameBuildExecutionFixture(): void {
  if (installed) return; installed = true; registerGameBuildExecutionBridge();
  const previous = pluginHostRuntime(); if (!previous) throw new Error("Install the host runtime first");
  const commit = "b".repeat(40);
  const part = { id: "movement", title: "Player movement", prompt: "Implement and commit keyboard movement", owns: ["player/"], outcomes: ["Player moves with keyboard controls"] };
  const run: Run = {
    id: "f948a03f-783c-48ce-89d9-fb6c461155b8", revision: 7, phase: "ready-to-land", message: "All required parts integrated; settled lead review and configured checks passed on this exact revision.", workedMs: 2500,
    request: { title: "Improve player movement", prompt: "Add keyboard movement", vendor: "codex", model: "gpt-5.4", totalMs: 600000, wrapMs: 60000, parallelWorkers: 2, mode: "goal", automaticLanding: false, checks: [{ id: "smoke", title: "Headless smoke", program: "godot", args: ["--headless", "--quit"], timeoutMs: 60000 }] },
    root: { canonical: "/games/puzzle-garden" }, originHead: "a".repeat(40), originBranch: "refs/heads/main", plan: { summary: "Implement movement within the player ownership seam", outcomes: part.outcomes, parts: [part] },
    tasks: [{ id: "worker", role: "worker", phase: "integrated", part, sessionId: "movement-native", thread: { worktree: "/games/worktrees/movement", base: "a".repeat(40) } }],
    evidence: [{ commit, checkId: "smoke", exitCode: 0, timedOut: false, unchanged: true, output: "Headless smoke passed", outputSha256: "c".repeat(64), commandSha256: "d".repeat(64), omittedBytes: 0, elapsedMs: 32 }],
    firstPassing: commit, latestPassing: commit, reviewedCommit: commit, review: { complete: true, summary: "Required keyboard movement implemented", repairs: [] }, integration: { worktree: "/games/worktrees/integration" }, events: ["Owner accepted the original limits", "Owner approved required outcomes and ownership", "Worker settled before integration", "Every configured check passed on the exact integration revision"], omittedEvents: 0,
  };
  setPluginHostRuntime({ ...previous, async call(identity, method, params) {
    if (identity.pluginId !== "cadre.game-build" || !method.startsWith("run.")) return previous.call(identity, method, params);
    if (method === "run.list") return { ok: true, value: [{ id: run.id, title: run.request.title, revision: run.revision, phase: run.phase, message: run.message, workedMs: run.workedMs, totalMs: run.request.totalMs }] };
    if (method === "run.read") return { ok: true, value: structuredClone(run) };
    if ((params as { revision?: number }).revision !== run.revision) return { ok: false, error: { message: "Refresh to load the latest run" } };
    if (method === "run.repair") {
      run.phase = "paused"; run.message = "Exact-parent landing merge retained; original project is unchanged.";
      run.landingRepairs = [{ operationId: (params as { operationId: string }).operationId, source: commit,
        destination: "e".repeat(40), destinationBranch: "refs/heads/main", stage: "prepared", thread: { worktree: "/games/worktrees/landing-repair", phase: "ready" } }];
    }
    else if (method === "run.acceptRepair") {
      run.landingRepairs![0].stage = "accepted"; run.landingRepairs![0].result = "f".repeat(40);
      run.review = undefined; run.reviewedCommit = undefined;
      run.message = "Owner accepted committed repair; fresh lead review and all checks still required.";
    }
    else if (method === "run.land") { run.phase = "closed"; run.landed = commit; run.message = "Exact checked integration landed by guarded fast-forward. Gameplay and visual judge scores remain unmeasured."; }
    else if (method === "run.stop") { run.phase = "paused"; run.message = "Clean pause with settled writers"; }
    else return { ok: false, error: { message: "This browser fixture does not execute native workers" } };
    run.revision++; return { ok: true, value: structuredClone(run) };
  } });
}
