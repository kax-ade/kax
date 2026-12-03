import { describe, expect, it } from "vitest";
import { MachinePluginState, validatePluginManifest } from "@cadre/protocol";
import { BUILTIN_PROVIDER_ROSTER, BUNDLED_PLUGIN_ROSTER } from "./pluginRoster.js";

/**
 * The scenario roster is what every plugin screenshot and e2e spec sees in place of a daemon. Its
 * predecessor was five hand-written manifests that nothing checked against the wire schema, so a
 * field the protocol gained or renamed could leave the scenarios painting a roster no daemon would
 * ever send. Now the entries are the real package manifests; this is the check that they parse.
 */
describe("BUNDLED_PLUGIN_ROSTER", () => {
  it("lists the bundled packages once each, by id", () => {
    // **The roster is the daemon's own list, so it moves when the submodule does.** It carried nine
    // packages until `cadre.git-panel` was added to `plugins/` (#1095) and this list was not — which
    // is why no scenario or screenshot could show the git section the plugin contributes, and
    // why the built-in-vs-plugin duplication went unseen. The two are kept level now.
    expect(BUNDLED_PLUGIN_ROSTER.map((plugin) => plugin.manifest.id).sort()).toEqual([
      "cadre.3d-previewer", "cadre.asset-studio", "cadre.core", "cadre.desktop-pet", "cadre.game-build", "cadre.game-design", "cadre.game-export", "cadre.game-ideas", "cadre.game-library", "cadre.game-preview", "cadre.gear-zero-assets", "cadre.gear-zero-help", "cadre.gear-zero-sync", "cadre.git-panel", "cadre.github", "cadre.gitlab", "cadre.godot-play", "cadre.perforce", "cadre.phone-check", "cadre.project-coordinator", "cadre.remote-file-manager", "cadre.tripo", "cadre.ui-studio", "cadre.zero-theme",
    ]);
  });

  it("parses every entry with the wire schema and the manifest's cross-field rule", () => {
    for (const plugin of BUNDLED_PLUGIN_ROSTER) {
      const parsed = MachinePluginState.safeParse(plugin);
      expect(parsed.success, `${plugin.manifest.id}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`).toBe(true);
      expect(validatePluginManifest(plugin.manifest), plugin.manifest.id).toEqual([]);
    }
  });

  it("has a separate, enabled roster of the built-in providers that parses as the wire does", () => {
    expect(BUILTIN_PROVIDER_ROSTER.map((plugin) => plugin.manifest.id)).toEqual(["cadre.claude", "cadre.codex", "cadre.gemini"]);
    for (const plugin of BUILTIN_PROVIDER_ROSTER) {
      expect(MachinePluginState.safeParse(plugin).success, plugin.manifest.id).toBe(true);
      expect(validatePluginManifest(plugin.manifest), plugin.manifest.id).toEqual([]);
      expect(plugin.enabled, plugin.manifest.id).toBe(true);
    }
  });

  it("stamps each entry as a bundled install of the manifest's own version, disabled", () => {
    for (const plugin of BUNDLED_PLUGIN_ROSTER) {
      expect(plugin.enabled, plugin.manifest.id).toBe(false);
      expect(plugin.installed, plugin.manifest.id).toMatchObject({ source: "bundled", version: plugin.manifest.version, platform: "any" });
    }
  });
});
