import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import type { GameBuildSupport } from "../plugins/bundled/api.js";
import { registerGameBuildBridge } from "../plugins/gameBuildBridge.js";
export type GameBuildFixture = { draft?: { path: string; prompt: string }; enabled: boolean; writable: boolean };
declare global { interface Window { __gameBuildFixture?: GameBuildFixture } }
let installed = false;
/** Real frame, actions and host IndexedDB. Only host project picking/draft opening and packaged control are doubled. */
export function installGameBuildFixture(store: StoreApi<SessionState>): void {
  if (installed) return; installed = true;
  const state: GameBuildFixture = { enabled: true, writable: true }; window.__gameBuildFixture = state;
  const support: GameBuildSupport = {
    scope: identity => JSON.stringify([identity.contextId, identity.machineId, "fixture-owner"]),
    current: identity => state.writable && identity.contextId === store.getState().active.contextId,
    watch: listener => store.subscribe(listener), chooseProject: async () => "/games/puzzle-garden",
    draftAvailable: () => !state.draft,
    openDraft: async (_identity, path, prompt) => { state.draft = { path, prompt }; },
    packaged: async () => [{ pluginId: "acme.camera", pluginName: "Camera tools", version: "1.0.0", name: "framing", enabled: state.enabled, available: true }],
    readPackaged: async () => "---\nname: framing\ndescription: Camera framing\n---\nCheck the camera during play.",
    togglePackaged: async (_identity, _plugin, _name, enabled) => { state.enabled = enabled; },
  };
  registerGameBuildBridge(support);
}
