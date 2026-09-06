import { buildChatListModel, type ChatListModel } from "./session-list.js";
import type { MachineRow } from "../store/context.js";
import type { SessionState } from "../store/store.js";
import type { PluginHeaderAction } from "./pluginHeaderActions.js";
import { normalize } from "../fs/sandbox.js";
import { registerPluginEditor } from "../workbench/pluginPane.js";
import { pluginBundleUrl } from "../workbench/pluginBundles.js";
import { getWorkspaceRoute, closeWorkspacePage } from "./workspacePages/route.js";

export interface PluginProjectTarget {
  machineId: string;
  machineName: string;
  workspacePath: string;
}

export function pluginProjectTargets(model: ChatListModel): PluginProjectTarget[] {
  if (!model.active || model.active.kind === "none") return [];
  return model.hosts.filter((host) => host.known && !host.pending).flatMap((host) =>
    host.paths.map(({ path }) => ({ machineId: host.machineId, machineName: host.name, workspacePath: normalize(path) })),
  );
}

export function pluginProjectAvailable(machine: MachineRow | undefined, action: PluginHeaderAction): boolean {
  return machine !== undefined && machine.online !== false && machine.supportsProjectContext === true
    && pluginBundleUrl(action.pluginId, action.contributionId) !== undefined
    && machine.plugins?.some((plugin) => plugin.enabled && plugin.manifest.id === action.pluginId
      && plugin.manifest.contributions.some((c) => c.kind === "editor" && c.id === action.contributionId)) === true;
}

/** A late dynamic import must not open a tab for a project the user has already left. */
export async function openProjectPlugin(
  store: { getState(): SessionState }, target: PluginProjectTarget, action: PluginHeaderAction,
): Promise<void> {
  const initial = store.getState();
  const requestedRoute = getWorkspaceRoute();
  const api = await registerPluginEditor();
  const current = store.getState();
  const model = buildChatListModel({
    machines: [...current.machines.values()], machineNames: current.machineNames,
    sessions: [...current.sessions.values()], projects: [...current.projects.values()],
    transcripts: current.transcripts, liveEventAt: current.liveEventAt,
    activeKey: current.activeProjectKey, org: current.org, workspaceId: current.active.workspaceId,
    contextKind: current.contexts.get(current.active.contextId)?.kind === "relay" ? "relay" : "local",
  });
  if (current.active.contextId !== initial.active.contextId || current.active.workspaceId !== initial.active.workspaceId
    || current.activeProjectKey !== initial.activeProjectKey || getWorkspaceRoute() !== requestedRoute
    || !pluginProjectAvailable(current.machines.get(target.machineId), action)
    || !pluginProjectTargets(model).some((path) => path.machineId === target.machineId && path.workspacePath === target.workspacePath)) return;
  await api.open({ ...action, workspacePath: target.workspacePath, contextId: initial.active.contextId, scopeLabel: `${target.machineName} · ${target.workspacePath}` }, target.machineId, action.title);
  if (getWorkspaceRoute() === requestedRoute) closeWorkspacePage();
}
