import type { PluginManifestMsg } from "@kax/protocol";
import { bundledPluginManifests } from "../workbench/pluginFrames.js";
import { isPluginInstalled, type InstalledPlugins } from "../workbench/pluginScope.js";
import type { Theme } from "./schema.js";
import { pluginThemeOf } from "./pluginTheme.js";

export { pluginThemeOf, pluginThemeId } from "./pluginTheme.js";

/**
 * Every `theme` contribution of every **installed** plugin this build ships, in manifest order. A
 * theme is `app`-level: the manifest is this build's own copy and the app-wide installed set is the
 * whole of its enablement -- no machine's roster has a say, and the picker works with no daemon in
 * reach. A plugin that is bundled but not installed contributes nothing, so its theme leaves the
 * Appearance picker the moment it is uninstalled and comes back the moment it is installed again.
 * `manifests` is a parameter for the tests; production reads the bundled table.
 */
export function pluginThemes(installed: InstalledPlugins, manifests: readonly PluginManifestMsg[] = bundledPluginManifests()): Theme[] {
  const out: Theme[] = [];
  for (const manifest of manifests) {
    if (!isPluginInstalled(installed, manifest.id)) continue;
    for (const contribution of manifest.contributions) {
      if (contribution.kind !== "theme") continue;
      const theme = pluginThemeOf(manifest.id, contribution);
      if (theme) out.push(theme);
    }
  }
  return out;
}
