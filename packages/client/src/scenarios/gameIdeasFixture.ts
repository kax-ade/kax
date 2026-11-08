import { CHECK_LABELS, FIELD_LABELS, type Brief } from "@cadre/game-ideas-plugin/model";
import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import type { GameIdeasSupport } from "../plugins/bundled/api.js";
import { registerGameIdeasBridge } from "../plugins/gameIdeasBridge.js";

export type GameIdeasFixture = { calls: number; writes: string[]; draft?: { path: string; prompt: string }; writable: boolean; failReplies: number; failWrites: number };
declare global { interface Window { __gameIdeasFixture?: GameIdeasFixture } }
let installed = false;
/** Real product bridge and IndexedDB. Only paid model work, the picker and machine disk are doubled. */
export function installGameIdeasFixture(store: StoreApi<SessionState>): void {
  if (installed) return; installed = true;
  const state: GameIdeasFixture = { calls: 0, writes: [], writable: true, failReplies: 0, failWrites: 0 }; window.__gameIdeasFixture = state;
  const support: GameIdeasSupport = {
    scope: identity => JSON.stringify([identity.contextId, identity.machineId, "fixture-viewer"]),
    current: identity => state.writable && identity.contextId === store.getState().active.contextId,
    watch: callback => store.subscribe(callback),
    readSettings: async () => ({ settings: { enabled: true, vendor: "claude", model: "fixture-idea-model" }, ready: true, version: "fixture-v1", ideaChat: true }),
    complete: async (_machine, draft) => {
      state.calls++; const input = JSON.parse(draft) as { mode: string; brief: Brief };
      if (state.failReplies > 0) { state.failReplies--; throw new Error("The idea provider is unavailable."); }
      return { type: "prompt.enhance.result", machineId: "machine-studio", requestId: `fixture-${state.calls}`, purpose: "idea", outcome: "ok", vendor: "claude", model: "fixture-idea-model",
        text: JSON.stringify({ reply: input.mode === "check" ? "The first playable should test whether caring for a garden feels rewarding." : "Try collecting rain to grow a little rooftop garden.",
          ...(input.mode === "check" ? { check: { points: Object.keys(CHECK_LABELS).map(key => ({ key, status: "question", note: "Test this with the smallest playable." })), topRisk: "The growing loop may need clearer player feedback." } } :
            { proposedBrief: Object.fromEntries(Object.keys(FIELD_LABELS).map(key => [key, `Rooftop garden: ${key === "artStyle" ? "paper textures and soft green light" : key === "firstPlayable" ? "one seed, one rain cloud, one harvest" : key}`])) }) }),
      };
    },
    chooseParent: async () => "/games",
    createDirectory: async (_machine, path) => { state.writes.push(path); },
    makeDirectory: async (_machine, path) => { state.writes.push(path); },
    writeFile: async (_machine, path) => { if (state.failWrites > 0) { state.failWrites--; throw new Error("The destination is full."); } state.writes.push(path); },
    draftAvailable: () => !state.draft,
    openDraft: async (_identity, path, prompt) => { state.draft = { path, prompt }; },
  };
  registerGameIdeasBridge(support);
}
