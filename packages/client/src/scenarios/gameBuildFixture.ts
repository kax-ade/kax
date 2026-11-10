import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import type { GameBuildSupport } from "../plugins/bundled/api.js";
import { observeBuildProject } from "../plugins/gameBuildObservations.js";
import { seedSession, seedTranscript, claudeSession } from "./seed.js";
import { sampleNativeReport, NATIVE_RUN } from "./gameBuildNativeReportFixture.js";
import { registerGameBuildBridge } from "../plugins/gameBuildBridge.js";
export type GameBuildFixture = { draft?: { path: string; prompt: string }; enabled: boolean; writable: boolean; seedObservations(): void };
declare global { interface Window { __gameBuildFixture?: GameBuildFixture } }
let installed = false;
/** Real frame, actions and host IndexedDB. Host picking/draft opening, packaged control and repository replies are doubled; seeded sessions pass through actual selectors. */
export function installGameBuildFixture(store: StoreApi<SessionState>): void {
  if (installed) return; installed = true;
  const state: GameBuildFixture = { enabled: true, writable: true, seedObservations() {
    seedSession(store, claudeSession("build-chat", "/games/puzzle-garden", { machineId: "machine-studio", name: "Puzzle project chat" }));
    seedSession(store, claudeSession("build-child", "/worktrees/puzzle-input", { machineId: "machine-studio", name: "Input child", parentSessionId: "build-chat" }));
    seedTranscript(store, "build-chat", [{ kind: "user_message", data: { text: "Inspect puzzle input" } }, { kind: "tool_call", data: { name: "Read", id: "read-input" } }]);
  } }; window.__gameBuildFixture = state;
  const support: GameBuildSupport = {
    scope: identity => JSON.stringify([identity.contextId, identity.machineId, "fixture-owner"]),
    current: identity => state.writable && identity.contextId === store.getState().active.contextId,
    watch: listener => store.subscribe(listener), chooseProject: async () => "/games/puzzle-garden",
    draftAvailable: () => !state.draft,
    openDraft: async (_identity, path, prompt, _signal, beforeCommit) => { await beforeCommit?.(); state.draft = { path, prompt }; },
    observe: (identity, project, selected) => observeBuildProject({ getState: store.getState, readVcsSummary: async () => ({ repo: { commitsTruncated: false, commits: [{ sha: "d".repeat(40), shortSha: "ddddddd", subject: "Fixture repository commit", author: "Scenario owner" }] } }) }, identity, project, selected),
    observeNative: async (_identity, _project, selected) => ({ observedAt: "2026-11-08T01:00:00Z", complete: true,
      runs: [{ id: NATIVE_RUN, title: "Native puzzle build", phase: "waiting", revision: 12, workedMs: 12000, totalMs: 60000, message: "Candidate failed; input integrated and camera running" }],
      ...(selected ? { selectedRunId: selected, ...(selected === NATIVE_RUN ? { report: sampleNativeReport() } : { error: "Selected native run unavailable" }) } : {}) }),
    packaged: async () => [{ pluginId: "acme.camera", pluginName: "Camera tools", version: "1.0.0", name: "framing", enabled: state.enabled, available: true }],
    readPackaged: async () => "---\nname: framing\ndescription: Camera framing\n---\nCheck the camera during play.",
    togglePackaged: async (_identity, _plugin, _name, enabled) => { state.enabled = enabled; },
  };
  registerGameBuildBridge(support);
}
