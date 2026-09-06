/** Scope is host-bound. A frame cannot choose another directory or connection in its payload. */
export interface PluginScope {
  sessionId?: string;
  workspacePath?: string;
  contextId?: string;
}

export function validPluginScope(value: PluginScope): boolean {
  const nonempty = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;
  return (value.contextId === undefined || nonempty(value.contextId)) && (
    (nonempty(value.sessionId) && value.workspacePath === undefined)
    || (value.sessionId === undefined && nonempty(value.workspacePath) && nonempty(value.contextId))
  );
}

export function samePluginScope(a: PluginScope, b: PluginScope): boolean {
  return a.sessionId === b.sessionId && a.workspacePath === b.workspacePath && a.contextId === b.contextId;
}

export function pluginScopeKey(scope: PluginScope & { machineId: string }): string {
  return JSON.stringify([scope.contextId ?? "", scope.machineId,
    scope.workspacePath === undefined ? "session" : "project", scope.workspacePath ?? scope.sessionId]);
}
