/**
 * The scope an open plugin instance is bound to: the anchors of the scope chain (`@cadre/protocol`'s
 * `plugin-anchors`) plus the connection they were resolved through. Scope is host-bound -- a frame
 * cannot choose another connection or anchor in its payload -- and the chain rule lives in one place,
 * `pluginLevelOf`, rather than being re-derived from which fields happen to be present.
 */

import { pluginLevelOf, samePluginAnchors, type PluginAnchors } from "@cadre/protocol";

export interface PluginScope extends PluginAnchors {
  /** The connection (`local`, or a relay context id) the anchors belong to. Client-side only. */
  contextId?: string;
}

/** A well-formed chain (`pluginLevelOf` is defined) with a non-empty `contextId` when one is present. */
export function validPluginScope(value: PluginScope): boolean {
  const nonempty = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;
  return (value.contextId === undefined || nonempty(value.contextId)) && pluginLevelOf(value) !== undefined;
}

/** The three anchors and the connection -- every field that decides which tab a scope names. */
export function samePluginScope(a: PluginScope, b: PluginScope): boolean {
  return samePluginAnchors(a, b) && a.contextId === b.contextId;
}

/**
 * A stable string for one scope. **The layout is a storage format**: `studioWorkspaceBridge.ts`
 * keys Asset Studio's persisted documents by it, so the `session` and `project` shapes must stay
 * byte-identical to what earlier builds wrote -- `[contextId, machineId, level, the level's own
 * anchor]`. A session instance keys by its session even when it also carries its directory.
 */
export function pluginScopeKey(scope: PluginScope): string {
  const level = pluginLevelOf(scope) ?? "invalid";
  const anchor = level === "session" ? scope.sessionId : level === "project" ? scope.workspacePath : "";
  return JSON.stringify([scope.contextId ?? "", scope.machineId ?? "", level, anchor ?? ""]);
}
