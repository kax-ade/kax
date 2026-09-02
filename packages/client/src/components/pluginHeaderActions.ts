import type { MachinePluginStateMsg } from "@cadre/protocol";

/** One button `SessionHeader` renders: an enabled plugin's editor contribution. */
export interface PluginHeaderAction {
  pluginId: string;
  contributionId: string;
  title: string;
}

/**
 * Every `editor` contribution from every **enabled** plugin on this machine, in manifest order.
 *
 * Filtered on `enabled` here rather than left to the caller, because this is the one rule design
 * asks for by name: "a disabled plugin is visible in settings but unavailable elsewhere" -- and
 * the session header is the "elsewhere" this function feeds. A plugin that is merely present in the
 * roster (bundled, but off) contributes no button, the same way `PluginsSection` still lists it
 * without letting anything route to it.
 */
export function pluginHeaderActions(plugins: readonly MachinePluginStateMsg[] | undefined): PluginHeaderAction[] {
  if (!plugins) return [];
  const actions: PluginHeaderAction[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    for (const contribution of plugin.manifest.contributions) {
      if (contribution.kind !== "editor") continue;
      actions.push({ pluginId: plugin.manifest.id, contributionId: contribution.id, title: contribution.title });
    }
  }
  return actions;
}
