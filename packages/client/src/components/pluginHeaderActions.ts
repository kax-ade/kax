import type { MachinePluginStateMsg, PluginScopeLevelMsg } from "@cadre/protocol";
import { bundledPluginManifests } from "../workbench/pluginFrames.js";
import { contributionOffered, type InstalledPlugins } from "../workbench/pluginScope.js";

/** One button an entry point renders: an enabled plugin's editor contribution. */
export interface PluginHeaderAction {
  pluginId: string;
  contributionId: string;
  title: string;
}

/**
 * Every `editor` or `panelView` contribution an entry point standing at `level` may offer, from
 * every **enabled** plugin on this machine, in manifest order.
 *
 * Both arms open a right-panel tab through the same resolver, so both are offered here: a
 * `panelView` is a tab whose contents a frame chooses, an `editor` one whose tab is a fixed surface.
 * Offering only the editor would leave the newer arm reachable from nowhere.
 *
 * Two rules, both design's by name. "A disabled plugin is visible in settings but unavailable
 * elsewhere" -- the header and the sidebar are the "elsewhere" this feeds, so a plugin that is
 * merely present in the roster (bundled, but off) contributes no button while the Plugin Store
 * still lists it. And a contribution declares the shallowest scope it works at: a session header
 * stands at `session` and may offer everything; a project sidebar stands at `project` and may not
 * offer a contribution whose `scope.min` is `session`.
 */
export function pluginHeaderActions(plugins: readonly MachinePluginStateMsg[] | undefined, level: PluginScopeLevelMsg, installed: InstalledPlugins): PluginHeaderAction[] {
  if (!plugins) return [];
  const actions: PluginHeaderAction[] = [];
  for (const plugin of plugins) {
    for (const contribution of plugin.manifest.contributions) {
      if ((contribution.kind !== "editor" && contribution.kind !== "panelView")
        || !contributionOffered(plugin, contribution.id, level, installed)) continue;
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
 * Every `widget` contribution of every **installed** plugin this build ships, in manifest order.
 * Kept apart from {@link pluginHeaderActions} on purpose: an editor opens a tab, a widget floats over
 * the workbench, and the header renders them as different controls (an item and a checkbox). A
 * widget floats over the whole app, so it is `app`-level: enumerated from this build's bundled
 * manifests rather than any machine's roster, offered by the installed set alone, and there with
 * no daemon in reach at all. One whose `scope.min` is deeper is not a widget this layer knows how
 * to place, and none exists.
 */
export function pluginWidgetActions(installed: InstalledPlugins): PluginWidgetAction[] {
  const actions: PluginWidgetAction[] = [];
  for (const manifest of bundledPluginManifests()) {
    for (const contribution of manifest.contributions) {
      if (contribution.kind !== "widget" || !contributionOffered({ manifest }, contribution.id, "app", installed)) continue;
      actions.push({ pluginId: manifest.id, contributionId: contribution.id, title: contribution.title });
    }
  }
  return actions;
}
