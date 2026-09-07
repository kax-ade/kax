/**
 * What a contribution's declared scope is, and whether an entry point may offer it.
 *
 * The roster is the authority, but a roster can predate `scope`: a daemon built before the field
 * existed reports the same manifests without it. Rather than a hand-written table keyed on plugin
 * id, the gap is filled from this build's own copy of the same `manifest.json`
 * (`pluginBundles.ts`), and a plugin this build does not ship falls back to `session..session` --
 * the one level such a daemon served a call at.
 */

import type { MachinePluginStateMsg, PluginManifestMsg, PluginScopeMsg } from "@cadre/protocol";
import { pluginLevelAtLeast, type PluginScopeLevelMsg } from "@cadre/protocol";
import { bundledPluginManifest } from "./pluginBundles.js";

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

/** Whether an entry point standing at `level` may offer this contribution: enabled, and `level >= min`. */
export function contributionOffered(plugin: MachinePluginStateMsg, contributionId: string, level: PluginScopeLevelMsg): boolean {
  if (!plugin.enabled) return false;
  const scope = contributionScope(plugin.manifest, contributionId);
  return scope !== undefined && pluginLevelAtLeast(level, scope.min);
}
