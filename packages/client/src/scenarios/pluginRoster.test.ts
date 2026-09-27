import { describe, expect, it } from "vitest";
import { MachinePluginState, validatePluginManifest } from "@cadre/protocol";
import { BUNDLED_PLUGIN_ROSTER } from "./pluginRoster.js";

/**
 * The scenario roster is what every plugin screenshot and e2e spec sees in place of a daemon. Its
 * predecessor was five hand-written manifests that nothing checked against the wire schema, so a
 * field the protocol gained or renamed could leave the scenarios painting a roster no daemon would
 * ever send. Now the entries are the real package manifests; this is the check that they parse.
 */
describe("BUNDLED_PLUGIN_ROSTER", () => {
  it("lists the nine bundled packages once each, by id", () => {
    expect(BUNDLED_PLUGIN_ROSTER.map((plugin) => plugin.manifest.id).sort()).toEqual([
      "cadre.3d-previewer", "cadre.asset-studio", "cadre.desktop-pet", "cadre.gear-zero-assets", "cadre.gear-zero-help", "cadre.gear-zero-sync", "cadre.godot-play", "cadre.ui-studio", "cadre.zero-theme",
    ]);
  });

  it("parses every entry with the wire schema and the manifest's cross-field rule", () => {
    for (const plugin of BUNDLED_PLUGIN_ROSTER) {
      const parsed = MachinePluginState.safeParse(plugin);
      expect(parsed.success, `${plugin.manifest.id}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`).toBe(true);
      expect(validatePluginManifest(plugin.manifest), plugin.manifest.id).toEqual([]);
    }
  });

  it("stamps each entry as a bundled install of the manifest's own version, disabled", () => {
    for (const plugin of BUNDLED_PLUGIN_ROSTER) {
      expect(plugin.enabled, plugin.manifest.id).toBe(false);
      expect(plugin.installed, plugin.manifest.id).toMatchObject({ source: "bundled", version: plugin.manifest.version, platform: "any" });
    }
  });
});
