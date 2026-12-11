import { describe, expect, it } from "vitest";
import { MachinePluginState, validatePluginManifest } from "@kax/protocol";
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
    // packages until `kax.git-panel` was added to `plugins/` (#1095) and this list was not — which
    // is why no scenario or screenshot could show the git section the plugin contributes, and
    // why the built-in-vs-plugin duplication went unseen. The two are kept level now.
    expect(BUNDLED_PLUGIN_ROSTER.map((plugin) => plugin.manifest.id).sort()).toEqual([
      "kax.3d-previewer", "kax.asset-studio", "kax.core", "kax.desktop-pet", "kax.game-build", "kax.game-design", "kax.game-export", "kax.game-ideas", "kax.game-library", "kax.game-preview", "kax.gear-zero-assets", "kax.gear-zero-help", "kax.gear-zero-sync", "kax.git-panel", "kax.github", "kax.gitlab", "kax.godot-play", "kax.perforce", "kax.phone-check", "kax.project-coordinator", "kax.remote-file-manager", "kax.tripo", "kax.ui-studio", "kax.zero-theme",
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
    expect(BUILTIN_PROVIDER_ROSTER.map((plugin) => plugin.manifest.id)).toEqual(["kax.claude", "kax.codex", "kax.gemini"]);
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
