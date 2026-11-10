/**
 * What a contribution's declared scope is, and whether an entry point may offer it.
 *
 * Whether a contribution is *offerable* has two layers -- installed app-wide, enabled on the machine --
 * and one rule, `contributionOffered`, applies both.
 *
 * The roster is the authority on scope, but a roster can predate `scope`: a daemon built before the field
 * existed reports the same manifests without it. Rather than a hand-written table keyed on plugin
 * id, the gap is filled from this build's own copy of the same `manifest.json`
 * (`pluginFrames.ts`), and a plugin this build does not ship falls back to `session..session` --
 * the one level such a daemon served a call at.
 */

import type { MachinePluginStateMsg, PluginManifestMsg, PluginScopeMsg } from "@cadre/protocol";
import { pluginLevelAtLeast, type PluginScopeLevelMsg } from "@cadre/protocol";
import { bundledPluginManifest } from "./pluginFrames.js";

const SESSION_ONLY: PluginScopeMsg = { min: "session", max: "session" };

/** `undefined`: no such contribution, or a theme (which has no scope). `null`: present but unscoped. */
function declaredScope(manifest: PluginManifestMsg, contributionId: string): PluginScopeMsg | undefined | null {
  const contribution = manifest.contributions.find((candidate) => candidate.id === contributionId);
  if (!contribution || contribution.kind === "theme") return undefined;
  return (contribution as { scope?: PluginScopeMsg }).scope ?? null;
}

/**
 * The scope of one contribution: declared by the roster's manifest; else by this build's bundled
 * copy of the same plugin's manifest; else session-only. `undefined` for a theme or an unknown id.
 */
export function contributionScope(manifest: PluginManifestMsg, contributionId: string): PluginScopeMsg | undefined {
  const declared = declaredScope(manifest, contributionId);
  if (declared === undefined) return undefined;
  if (declared !== null) return declared;
  const bundled = bundledPluginManifest(manifest.id);
  const fallback = bundled ? declaredScope(bundled, contributionId) : null;
  return fallback ?? SESSION_ONLY;
}

/** The app-wide installed set as the store holds it: `undefined` is "never recorded", which offers nothing. */
export type InstalledPlugins = readonly string[] | undefined;

export function isPluginInstalled(installed: InstalledPlugins, pluginId: string): boolean {
  return installed !== undefined && installed.includes(pluginId);
}

/**
 * Whether an entry point standing at `level` may offer this contribution. One rule for both layers
 * of enablement (spec §3, D5): the plugin must be installed app-wide, and -- unless the contribution
 * is `app`-level, which no machine has a say in -- enabled on the machine whose roster `plugin` came
 * from, with `level` at or above the contribution's `min`.
 */
export function contributionOffered(
  plugin: Pick<MachinePluginStateMsg, "manifest"> & Partial<Pick<MachinePluginStateMsg, "enabled" | "blocked">>,
  contributionId: string,
  level: PluginScopeLevelMsg,
  installed: InstalledPlugins,
): boolean {
  if (!isPluginInstalled(installed, plugin.manifest.id)) return false;
  const scope = contributionScope(plugin.manifest, contributionId);
  if (scope === undefined || !pluginLevelAtLeast(level, scope.min)) return false;
  if (scope.min === "app" && level === "app") return true;
  return plugin.enabled === true && !plugin.blocked?.length;
}
