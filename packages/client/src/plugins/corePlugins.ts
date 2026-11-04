import { PROVIDER_IDS } from "@cadre/protocol";

/** Essential bundled plugins installed app-wide on first launch and once on upgrade. */
export const CORE_PLUGIN_IDS: readonly string[] = [
  "cadre.git-panel",
  "cadre.core",
  "cadre.github",
  ...PROVIDER_IDS.map((id) => `cadre.${id}`),
];
