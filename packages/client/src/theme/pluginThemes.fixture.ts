import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PluginManifest, type MachinePluginStateMsg } from "@cadre/protocol";
import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";

/**
 * The real bundled manifest, parsed through the protocol schema -- so a test built on it fails when
 * the manifest file does, which a restated copy never would. Test-only; the client build never
 * reads `plugins/` (the daemon reports the roster).
 */
export const ZERO_THEME_MANIFEST_PATH = resolve(fileURLToPath(import.meta.url), "../../../../../plugins/zero-theme/manifest.json");

export const ZERO_THEME_PLUGIN: MachinePluginStateMsg = {
  manifest: PluginManifest.parse(JSON.parse(readFileSync(ZERO_THEME_MANIFEST_PATH, "utf8"))),
  enabled: false,
};

/** One online local machine `m-1` carrying `plugins`, the way `PluginStorePage.test.tsx` seeds it. */
export function seedLocalMachine(store: StoreApi<SessionState>, plugins: readonly MachinePluginStateMsg[]): void {
  store.getState().setMachines([{
    machineId: "m-1",
    name: "Studio",
    online: true,
    capabilities: [],
    lastSeenAt: "2026-09-03T00:00:00.000Z",
    plugins,
  }]);
}
