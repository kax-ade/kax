import { PROVIDER_IDS } from "@cadre/protocol";
import corePluginPackages from "../../core-plugin-packages.json" with { type: "json" };

/** Essential bundled plugins installed app-wide on first launch and once on upgrade. */
export const CORE_PLUGIN_IDS: readonly string[] = [
  ...corePluginPackages,
  ...PROVIDER_IDS.map((id) => `cadre.${id}`),
];
