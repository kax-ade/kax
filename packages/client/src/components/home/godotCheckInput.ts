import { useEffect, useState } from "react";
import { useController } from "../../react/context.js";
import type { GodotCheckInput } from "./environmentChecks.js";

import { godotPlugins, godotCheckInput } from "./godotPlugins.js";
export { godotPlugins, godotCheckInput, GODOT_PATH_SETTING } from "./godotPlugins.js";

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
