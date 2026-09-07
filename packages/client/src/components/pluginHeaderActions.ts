import type { MachinePluginStateMsg, PluginScopeLevelMsg } from "@cadre/protocol";
import { contributionOffered } from "../workbench/pluginScope.js";

/** One button an entry point renders: an enabled plugin's editor contribution. */
export interface PluginHeaderAction {
  pluginId: string;
  contributionId: string;
  title: string;
}

/**
 * Every `editor` contribution an entry point standing at `level` may offer, from every **enabled**
 * plugin on this machine, in manifest order.
 *
 * Two rules, both design's by name. "A disabled plugin is visible in settings but unavailable
 * elsewhere" -- the header and the sidebar are the "elsewhere" this feeds, so a plugin that is
 * merely present in the roster (bundled, but off) contributes no button while the Plugin Store
 * still lists it. And a contribution declares the shallowest scope it works at: a session header
 * stands at `session` and may offer everything; a project sidebar stands at `project` and may not
 * offer a contribution whose `scope.min` is `session`.
 */
export function pluginHeaderActions(plugins: readonly MachinePluginStateMsg[] | undefined, level: PluginScopeLevelMsg = "session"): PluginHeaderAction[] {
  if (!plugins) return [];
  const actions: PluginHeaderAction[] = [];
  for (const plugin of plugins) {
    for (const contribution of plugin.manifest.contributions) {
      if (contribution.kind !== "editor" || !contributionOffered(plugin, contribution.id, level)) continue;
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
 * the header renders them as different controls (an item and a checkbox). A widget floats over the
 * whole app, so it is offered at the `app` level: one whose `scope.min` is deeper is not a widget
 * this layer knows how to place, and none exists.
 */
export function pluginWidgetActions(plugins: readonly MachinePluginStateMsg[] | undefined): PluginWidgetAction[] {
  if (!plugins) return [];
  const actions: PluginWidgetAction[] = [];
  for (const plugin of plugins) {
    for (const contribution of plugin.manifest.contributions) {
      if (contribution.kind !== "widget" || !contributionOffered(plugin, contribution.id, "app")) continue;
      actions.push({ pluginId: plugin.manifest.id, contributionId: contribution.id, title: contribution.title });
    }
  }
  return actions;
}
