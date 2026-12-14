import { PROVIDER_IDS } from "@kax/protocol";
import corePluginPackages from "../../core-plugin-packages.json" with { type: "json" };

/** Essential bundled plugins installed app-wide on first launch and once on upgrade. */
export const CORE_PLUGIN_IDS: readonly string[] = [
  ...corePluginPackages,
  ...PROVIDER_IDS.map((id) => `kax.${id}`),
];

export const DEFAULT_INSTALLED_PLUGINS: readonly string[] = ["kax.zero-theme", "kax.desktop-pet", ...CORE_PLUGIN_IDS];
