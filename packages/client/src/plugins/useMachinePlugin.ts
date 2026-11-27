import { useSyncExternalStore } from "react";
import { machinePlugin, onMachinePluginsChanged } from "../workbench/pluginRegistry.js";

export function useMachinePlugin(machineId: string | undefined, pluginId: string) {
  const plugin = useSyncExternalStore(onMachinePluginsChanged, () => machineId ? machinePlugin(machineId, pluginId) : undefined);
  return plugin?.enabled && !plugin.blocked?.length ? plugin : undefined;
}
