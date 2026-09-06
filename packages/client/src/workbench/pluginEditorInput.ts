/**
 * Identity for a plugin editor tab, split out of `pluginPane.ts` for the reason
 * `sessionEditorInput.ts` gives for the same split: everything in `pluginPane.ts` is defined inside
 * an async body that imports the VS Code service graph, which a jsdom unit test cannot load. These
 * functions are pure, so they are testable on their own. There is no persistence half: plugin tabs
 * are deliberately not serialized (see `registerPluginEditor`).
 */

import { samePluginScope } from "./pluginContext.js";
import type { PluginPaneRef } from "./pluginPane.js";
import { machinePlugin } from "./pluginRegistry.js";

/** The URI is identity; this is everything else a tab needs and the URI does not carry. */
export interface PluginEditorRef extends PluginPaneRef {
  machineId: string;
  /** The tab's label. */
  title: string;
}

/** Editor identity includes the connection, machine and bound session or checkout. */
export function pluginEditorMatches(a: PluginPaneRef, b: PluginPaneRef): boolean {
  return a.pluginId === b.pluginId && a.contributionId === b.contributionId && samePluginScope(a, b) && a.machineId === b.machineId;
}

/**
 * The label a freshly-opened tab gets, read from the manifest's own contribution rather than
 * carried by the caller a second time -- the session header already knows it (it built the menu
 * item from the same manifest), but the registry is the single place to read it from.
 */
export function pluginContributionTitle(machineId: string, pluginId: string, contributionId: string): string | undefined {
  const plugin = machinePlugin(machineId, pluginId);
  if (!plugin?.enabled) return undefined;
  const contribution = plugin.manifest.contributions.find((entry) => entry.id === contributionId);
  return contribution && "title" in contribution ? contribution.title : undefined;
}
