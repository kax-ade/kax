import { useEffect, useState } from "react";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { useController } from "../../react/context.js";
import type { PluginConfigSnapshot } from "../../store/controller.js";
import type { GodotCheckInput } from "./environmentChecks.js";

/** The setting a Godot-using plugin names its executable by; the daemon searches for it (#1384). */
export const GODOT_PATH_SETTING = "godotPath";

/** The enabled plugins that run Godot: those declaring a `godotPath` text setting. */
export function godotPlugins(plugins: readonly MachinePluginStateMsg[]): MachinePluginStateMsg[] {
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
  plugins: readonly MachinePluginStateMsg[],
  configs: readonly PluginConfigSnapshot[],
): GodotCheckInput {
  const unset = plugins.filter((_, index) => (configs[index]?.values[GODOT_PATH_SETTING] ?? "").trim() === "");
  return {
    plugins: unset.map((plugin) => plugin.manifest.name),
    configured: unset.length === 0,
    detected: configs.find((config) => config.detected?.[GODOT_PATH_SETTING] !== undefined)?.detected?.[GODOT_PATH_SETTING] ?? [],
  };
}

/**
 * Read the Godot check's input from the local machine, again whenever `revision` changes. A read that
 * fails leaves the check silent rather than reporting a Godot problem it could not see.
 */
export function useGodotCheckInput(machineId: string | undefined, revision: unknown): GodotCheckInput | undefined {
  const controller = useController();
  const [input, setInput] = useState<GodotCheckInput>();
  useEffect(() => {
    if (machineId === undefined) return;
    let live = true;
    void (async () => {
      const roster = await controller.readMachinePlugins(machineId);
      const plugins = godotPlugins(roster.plugins);
      const configs = await Promise.all(plugins.map((plugin) => controller.readPluginConfig(machineId, plugin.manifest.id)));
      if (live) setInput(godotCheckInput(plugins, configs));
    })().catch(() => { if (live) setInput(undefined); });
    return () => { live = false; };
  }, [controller, machineId, revision]);
  return input;
}
