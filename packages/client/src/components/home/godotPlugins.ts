import type { MachinePluginStateMsg } from "@kax/protocol";
import type { GodotCheckInput } from "./environmentChecks.js";

interface PluginConfigSnapshot {
  values: Readonly<Record<string, string>>;
  secretsSet: readonly string[];
  detected?: Readonly<Record<string, readonly string[]>>;
}

type Candidate = { enabled: boolean; manifest: Pick<MachinePluginStateMsg["manifest"], "name" | "settings"> };

/** The setting a Godot-using plugin names its executable by; the daemon searches for it (#1384). */
export const GODOT_PATH_SETTING = "godotPath";

/** The enabled plugins that run Godot: those declaring a `godotPath` text setting. */
export function godotPlugins<T extends Candidate>(plugins: readonly T[]): T[] {
  return plugins.filter((plugin) => plugin.enabled
    && (plugin.manifest.settings ?? []).some((field) => field.key === GODOT_PATH_SETTING && field.kind === "text"));
}

/**
 * The Godot check's input from those plugins' settings (`configs[i]` is `plugins[i]`'s). Each plugin
 * runs its own path, so the ones left to the search are those with **no** path set: one plugin with
 * a path does not vouch for another without. The daemon runs one search for every plugin, so the
 * first config's `detected` speaks for all of them.
 */
export function godotCheckInput(
  plugins: readonly Candidate[],
  configs: readonly PluginConfigSnapshot[],
): GodotCheckInput {
  const unset = plugins.filter((_, index) => (configs[index]?.values[GODOT_PATH_SETTING] ?? "").trim() === "");
  return {
    plugins: unset.map((plugin) => plugin.manifest.name),
    configured: unset.length === 0,
    detected: configs.find((config) => config.detected?.[GODOT_PATH_SETTING] !== undefined)?.detected?.[GODOT_PATH_SETTING] ?? [],
  };
}
