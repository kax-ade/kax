import { registerGameExportBridge } from "../plugins/gameExportBridge.js";
import { pluginHostRuntime, setPluginHostRuntime } from "../plugins/hostRuntime.js";
let installed = false;
/** Product iframe/host bridge with an explicit daemon double; no export or phone proof. */
export function installGameExportFixture() {
  if (installed) return; installed = true;
  const previous = pluginHostRuntime();
  setPluginHostRuntime({
    canWrite: () => true,
    async call(identity, method, params) {
      if (identity.pluginId !== "cadre.game-export") { if (previous) return previous.call(identity, method, params); throw new Error("No fixture"); }
      if (method === "export.release") return { ok: true, value: { released: true } };
      if (method !== "export.review") return { ok: false, error: { message: "Native save is tested separately; this scenario is a review fixture." } };
      if ((params as { directory?: string }).directory === "missing") return { ok: false, error: { message: "The selected output must contain index.html." } };
      if ((params as { slim?: boolean }).slim) return { ok: true, value: { review: {
        id: "22222222-2222-4222-8222-222222222222", directory: "dist", slim: true, capturedBytes: 1196032, rawBytes: 278528, zipBytes: 278912, sha256: "b".repeat(64),
        included: [{ path: "index.html", bytes: 2048, reason: "Included unchanged" }, { path: "assets/game.js", bytes: 14336, reason: "Included unchanged" }, { path: "assets/forest.glb", bytes: 262144, reason: "Embedded JPEG/PNG pictures reduced to at most 2048 pixels" }],
        excluded: [{ path: "references", bytes: null, reason: "Source, reference or development directory (contents not inspected)" }, { path: "assets/old-tree.glb", bytes: 131072, reason: "No media name found in bounded captured text" }],
        optimizations: [{ path: "assets/forest.glb", beforeBytes: 1048576, afterBytes: 262144, reason: "Embedded JPEG/PNG pictures reduced to at most 2048 pixels" }],
        warnings: ["Inspect every held-back path and test the extracted game. Files outside the selected output are not inspected.", "Fonts retained whole when dynamic or outside text cannot be bounded. Packed Godot content is unchanged."],
      } } };
      return { ok: true, value: { review: { id: "11111111-1111-4111-8111-111111111111", directory: "dist", rawBytes: 1064960, zipBytes: 1065344, sha256: "a".repeat(64), included: [
        { path: "index.html", bytes: 2048, reason: "Included unchanged" }, { path: "assets/game.js", bytes: 14336, reason: "Included unchanged" }, { path: "assets/forest.png", bytes: 1048576, reason: "Included unchanged" },
      ], excluded: [{ path: ".env", bytes: null, reason: "Hidden entry (not inspected)" }, { path: "references", bytes: null, reason: "Source, reference or development directory (contents not inspected)" }, { path: "assets/game.js.map", bytes: 8192, reason: "Source, reference or credential filename" }] } } };
    },
    async upload(identity, request, bytes) { if (previous) return previous.upload(identity, request, bytes); throw new Error("No fixture upload"); },
    async download(identity, token) { if (previous) return previous.download(identity, token); throw new Error("No fixture download"); },
    sendInput: (identity, text) => previous?.sendInput(identity, text) ?? false,
  });
  registerGameExportBridge({ isLocal: () => true });
}
