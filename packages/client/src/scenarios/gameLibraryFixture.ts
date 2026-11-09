import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import type { GameLibrarySupport } from "../plugins/bundled/api.js";
import type { FileSystem } from "../fs/types.js";
import { registerGameLibraryBridge } from "../plugins/gameLibraryBridge.js";
export type GameLibraryFixture = { writes: string[]; directories: string[]; files: Record<string, string>; draft?: { path: string; prompt: string }; writable: boolean; failNextWrite?: boolean };
declare global { interface Window { __gameLibraryFixture?: GameLibraryFixture } }
let installed = false;
/** Real frame, product actions, Web Locks and durable IndexedDB; machine disk/picker are explicit doubles. */
export function installGameLibraryFixture(store: StoreApi<SessionState>): void {
  if (installed) return; installed = true;
  const state: GameLibraryFixture = { writes: [], directories: ["/games", "/games/existing", "/games/existing/vendor", "/games/existing/vendor/.git"], files: { "/games/existing/project.godot": "; original game", "/games/existing/NOTES.md": "Keep my notes" }, writable: true }; window.__gameLibraryFixture = state;
  const missing = () => Object.assign(new Error("No such file"), { code: "ENOENT" });
  const support: GameLibrarySupport = {
    scope: identity => JSON.stringify([identity.contextId, identity.machineId, "fixture-viewer"]),
    current: identity => state.writable && identity.contextId === store.getState().active.contextId,
    watch: callback => store.subscribe(callback), chooseFolder: async () => "/games",
    inspect: async (_machine, path) => {
      if (!state.directories.includes(path)) throw missing();
      return { path, registrationRoot: "/games", vcs: "git", candidates: [{ path, engine: state.files[`${path}/project.godot`] ? "godot" : state.files[`${path}/index.html`] ? "web" : "unknown", markers: [] }], nestedRepositories: path === "/games/existing" ? ["/games/existing/vendor"] : [], configurationPaths: ["/games/.claude"], incomplete: false, warnings: [] };
    },
    createDirectory: async (_machine, path) => { if (state.directories.includes(path)) throw new Error("Directory exists"); state.directories.push(path); state.writes.push(path); },
    writeExclusive: async (_machine, path, bytes) => { if (state.failNextWrite) { state.failNextWrite = false; throw new Error("Fixture disk full"); } if (state.files[path] !== undefined) throw new Error("File exists"); state.files[path] = new TextDecoder().decode(bytes); state.writes.push(path); },
    draftAvailable: () => !state.draft, openReviewedDraft: async (_identity, path, _root, prompt) => { state.draft = { path, prompt }; },
  };
  const fs: FileSystem = {
    readFile: async path => { if (state.files[path] === undefined) throw missing(); return state.files[path]; },
    stat: async path => { if (state.directories.includes(path)) return { size: 0, isDir: true }; if (state.files[path] === undefined) throw missing(); return { size: state.files[path].length, isDir: false }; },
    readDir: async () => [], writeFile: async () => { throw new Error("Overwrite not permitted"); }, mkdir: async () => { throw new Error("Recursive mkdir not permitted"); }, delete: async () => { throw new Error("Deletion not permitted"); }, rename: async () => { throw new Error("Rename not permitted"); },
  };
  registerGameLibraryBridge(support, () => fs);
}
