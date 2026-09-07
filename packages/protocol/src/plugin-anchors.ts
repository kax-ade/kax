/**
 * The plugin scope chain, as one rule.
 *
 * A plugin instance is bound by a chain of anchors -- `app < machine < project < session` -- and
 * the level of an instance is the deepest link it holds. `sessionId` and `workspacePath` each
 * require `machineId`; a session instance *usually* carries its `workspacePath` too (the resolver
 * fills it from the session's cwd) but is not required to, because the daemon takes a session's
 * directory from the session itself and an older client sends `{machineId, sessionId}` alone.
 *
 * Zod-free on purpose: `plugins/frame-runtime` imports this into every sandboxed frame document
 * through the `@cadre/protocol/plugin-anchors` subpath, and must not pull the schema barrel in.
 * The Rust twin is `crates/cadre-protocol/src/plugin_anchors.rs`; keep the two in step. The zod
 * enum `PluginScopeLevel` in `plugins.ts` lists the same four values for the wire.
 */

export const PLUGIN_SCOPE_LEVELS = ["app", "machine", "project", "session"] as const;
export type PluginScopeLevel = (typeof PLUGIN_SCOPE_LEVELS)[number];

/** The anchors one instance holds. See the module header for the chain rule. */
export interface PluginAnchors {
  machineId?: string;
  workspacePath?: string;
  sessionId?: string;
}

const present = (value: string | undefined): boolean => typeof value === "string" && value.trim().length > 0;
const absent = (value: string | undefined): boolean => value === undefined;

/**
 * The level of `anchors`, or `undefined` for a broken chain: a link without its machine, or a link
 * that is present but empty. `undefined` is a refusal everywhere it is read -- a caller that wants
 * a default must say so.
 */
export function pluginLevelOf(anchors: PluginAnchors): PluginScopeLevel | undefined {
  const { machineId, workspacePath, sessionId } = anchors;
  for (const link of [machineId, workspacePath, sessionId]) {
    if (!absent(link) && !present(link)) return undefined;
  }
  if (absent(machineId)) return absent(workspacePath) && absent(sessionId) ? "app" : undefined;
  if (!absent(sessionId)) return "session";
  if (!absent(workspacePath)) return "project";
  return "machine";
}

export function pluginLevelAtLeast(level: PluginScopeLevel, floor: PluginScopeLevel): boolean {
  return PLUGIN_SCOPE_LEVELS.indexOf(level) >= PLUGIN_SCOPE_LEVELS.indexOf(floor);
}

/** The lower of two levels. */
export function minPluginLevel(a: PluginScopeLevel, b: PluginScopeLevel): PluginScopeLevel {
  return pluginLevelAtLeast(a, b) ? b : a;
}

/**
 * Drop the links below `level`, and everything that is not a link. Never adds one: truncating
 * `{machineId}` to `session` is `{machineId}`.
 */
export function truncatePluginAnchors(anchors: PluginAnchors, level: PluginScopeLevel): PluginAnchors {
  const out: PluginAnchors = {};
  if (level === "app") return out;
  if (anchors.machineId !== undefined) out.machineId = anchors.machineId;
  if (level === "machine") return out;
  if (anchors.workspacePath !== undefined) out.workspacePath = anchors.workspacePath;
  if (level === "project") return out;
  if (anchors.sessionId !== undefined) out.sessionId = anchors.sessionId;
  return out;
}

export function samePluginAnchors(a: PluginAnchors, b: PluginAnchors): boolean {
  return a.machineId === b.machineId && a.workspacePath === b.workspacePath && a.sessionId === b.sessionId;
}
