import { registerProjectCoordinatorBridge } from "../plugins/projectCoordinatorBridge.js";
import type { Thread } from "@cadre/project-coordinator-plugin/model";
type NestedSnapshot = { id: string; phase: string; before: string; branch: string; commit: string; worktree: string; repositories: { path: string; head: string; branch: string; gitlink: string }[] };
type NestedInspection = { classification: string; detail: string; snapshot?: NestedSnapshot; backups: unknown[] };
import { pluginHostRuntime, setPluginHostRuntime } from "../plugins/hostRuntime.js";
let installed = false;
/** Product frame and host permissions, with explicit deterministic daemon replies. */
export function installProjectCoordinatorFixture(): void {
  if (installed) return; installed = true; registerProjectCoordinatorBridge();
  const previous = pluginHostRuntime(); if (!previous) throw new Error("Install the host runtime first");
  let nested: NestedInspection = { classification: "none", detail: "No nested snapshot was reviewed.", backups: [] };
  const thread: Thread = { id: "movement", title: "Improve player movement", revision: 7, phase: "ready", branch: "cadre/thread/movement", worktree: "/games/worktrees/movement", vendor: "codex", notes: [{ sequence: 1, kind: "decision", text: "Keep keyboard controls" }], turns: [{ id: "turn", prompt: "Improve movement and verify the dash.", before: "a".repeat(40), after: "b".repeat(40), changed: ["player/controller.gd", "tests/movement.gd"], outcome: "checkpointed-after-stop" }] };
  setPluginHostRuntime({ ...previous, async call(identity, method, params) {
    if (identity.pluginId !== "cadre.project-coordinator") return previous.call(identity, method, params);
    if (method === "nested.inspect") return { ok: true, value: structuredClone(nested) };
    if (method === "nested.review") {
      const snapshot: NestedSnapshot = { id: "10000000-0000-4000-8000-000000000001", phase: "reviewed", before: "a".repeat(40), branch: "refs/heads/main", commit: "c".repeat(40), worktree: "/private/cadre/nested/snapshot-frozen", repositories: [{ path: "game", head: "d".repeat(40), branch: "refs/heads/game-main", gitlink: "d".repeat(40) }] };
      nested = { snapshot, classification: "original-intact", detail: "Frozen review prepared. Consent has not been granted.", backups: [] };
      return { ok: true, value: structuredClone(snapshot) };
    }
    if (method === "nested.accept" && nested.snapshot && (params as { id?: string }).id === nested.snapshot.id) {
      nested.snapshot.phase = "accepted"; nested.detail = "Original nested files and Git metadata remain intact.";
      return { ok: true, value: structuredClone(nested.snapshot) };
    }
    if (method === "thread.list") return { ok: true, value: { threads: [structuredClone(thread)] } };
    if ((params as { revision?: number }).revision !== thread.revision) return { ok: false, error: { message: "Refresh to load the latest revision" } };
    if (method === "thread.preview") thread.landing = { id: "review-ticket", destination: "a".repeat(40), destinationBranch: "refs/heads/main", source: "b".repeat(40), applied: false };
    else if (method === "thread.land" && thread.landing) thread.landing.applied = true;
    else if (method === "thread.resolve") thread.phase = "resolved";
    else if (method === "thread.reopen") thread.phase = "ready";
    else if (method === "thread.delete") thread.phase = "deleted";
    else if (method === "thread.note") { const value = params as { kind: string; text: string }; thread.notes.push({ sequence: thread.notes.length + 1, ...value }); }
    else return { ok: false, error: { message: "This browser fixture does not execute native workers" } };
    thread.revision++; return { ok: true, value: structuredClone(thread) };
  } });
}
