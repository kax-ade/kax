/**
 * Identity and persistence for a plugin editor tab, split out of `pluginPane.ts` for the reason
 * `sessionEditorInput.ts` gives for the same split: everything in `pluginPane.ts` is defined inside
 * an async body that imports the VS Code service graph, which a jsdom unit test cannot load. These
 * functions are pure, so the rule that decides whether a tab survives a reload is testable on its
 * own.
 */

import type { PluginPaneRef } from "./pluginPane.js";
import { machinePlugin, pluginContributionStatus } from "./pluginRegistry.js";

/** The URI is identity; this is everything else a restored tab needs and the URI does not carry. */
export interface PluginEditorRef extends PluginPaneRef {
  machineId: string;
  /** The tab's label, so a restored pane does not have to guess at one from an id. */
  title: string;
}

/** Editor identity: the (plugin, contribution, session) triple the resource URI already names. */
export function pluginEditorMatches(a: PluginPaneRef, b: PluginPaneRef): boolean {
  return a.pluginId === b.pluginId && a.contributionId === b.contributionId && a.sessionId === b.sessionId;
}

const SERIALIZED_VERSION = 1;

/**
 * The serializer's write half. `machineId` travels because the resource does not carry it (see
 * `pluginPane.ts`'s header on why); `title` travels so a restore does not have to invent a label
 * before the enabled-plugin registry has necessarily been read again.
 */
export function serializePluginEditor(ref: PluginEditorRef): string {
  return JSON.stringify({
    v: SERIALIZED_VERSION,
    pluginId: ref.pluginId,
    contributionId: ref.contributionId,
    sessionId: ref.sessionId,
    machineId: ref.machineId,
    title: ref.title,
  });
}

/**
 * The serializer's read half, and **the one place restoration is refused for a reason that is not
 * a parse failure**: a plugin can be disabled, uninstalled, or have dropped the very contribution
 * this tab names, in the time between the layout being written and this build reading it back.
 */
export function deserializePluginEditor(raw: string): PluginEditorRef | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const payload = parsed as Record<string, unknown>;
  if (payload.v !== SERIALIZED_VERSION) return undefined;
  const { pluginId, contributionId, sessionId, machineId, title } = payload;
  if (
    typeof pluginId !== "string" || !pluginId
    || typeof contributionId !== "string" || !contributionId
    || typeof sessionId !== "string" || !sessionId
    || typeof machineId !== "string" || !machineId
    || typeof title !== "string" || !title
  ) {
    return undefined;
  }
  // Only a *known* no refuses a structurally valid tab; a pending roster keeps it. See above.
  if (pluginContributionStatus(machineId, pluginId, contributionId) === "disabled") return undefined;
  return { pluginId, contributionId, sessionId, machineId, title };
}

/**
 * The label a freshly-opened tab gets, read from the manifest's own contribution rather than
 * carried by the caller a second time -- the session header already knows it (it built the button
 * from the same manifest), but the registry is the single place that agrees with what
 * {@link deserializePluginEditor} would say on a reload, so a title that only one of the two paths
 * computes can never drift from the other.
 */
export function pluginContributionTitle(machineId: string, pluginId: string, contributionId: string): string | undefined {
  const plugin = machinePlugin(machineId, pluginId);
  if (!plugin?.enabled) return undefined;
  const contribution = plugin.manifest.contributions.find((entry) => entry.id === contributionId);
  return contribution && "title" in contribution ? contribution.title : undefined;
}
