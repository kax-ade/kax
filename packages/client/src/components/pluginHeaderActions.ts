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

/** One checkbox `SessionHeader` renders: an enabled plugin's widget contribution, shown or hidden. */
export interface PluginWidgetAction {
  pluginId: string;
  contributionId: string;
  title: string;
}

/**
 * Every `widget` contribution from every **enabled** plugin on this machine, in manifest order --
 * the same rule as {@link pluginHeaderActions}, for the other kind of UI a plugin can contribute.
 * Kept apart from it on purpose: an editor opens a tab, a widget floats over the workbench, and
 * the header renders them as different controls (an item and a checkbox).
 */
export function pluginWidgetActions(plugins: readonly MachinePluginStateMsg[] | undefined): PluginWidgetAction[] {
  if (!plugins) return [];
  const actions: PluginWidgetAction[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    for (const contribution of plugin.manifest.contributions) {
      if (contribution.kind !== "widget") continue;
      actions.push({ pluginId: plugin.manifest.id, contributionId: contribution.id, title: contribution.title });
    }
  }
  return actions;
}
