import { addFolder, type AddFolderController } from "../components/addFolder.js";
import { openPlugin, type OpenPluginDeps } from "../components/openPlugin.js";
import { choosePluginTarget } from "../components/pluginTarget.js";
import { selectLocalMachineId } from "../store/context.js";
import { pluginTargetWritable, pluginWorkspace } from "./hostInstall.js";
import type { PluginIdentity } from "./pluginClient.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import { isUnderRoot } from "../fs/sandbox.js";
import type { GodotPlayEnvelope } from "@cadre/godot-play-plugin/contract";

/** Only a host-owned picker can grant a different directory to a new plugin tab. */
export async function chooseGodotPlayDirectory(
  deps: OpenPluginDeps & { controller: AddFolderController }, identity: PluginIdentity, signal: AbortSignal,
): Promise<void> {
  const current = () => {
    const state = deps.store.getState();
    return !signal.aborted && identity.contextId === "local" && state.active.contextId === "local"
      && selectLocalMachineId(state) === identity.machineId && pluginTargetWritable(state, identity);
  };
  if (!current()) return;
  let path = await (deps.choose ?? choosePluginTarget)({ link: "project", pluginTitle: "Godot Play", options: [], contextId: "local",
    directory: { machineId: identity.machineId, initialPath: pluginWorkspace(deps.store.getState(), identity) } }, signal);
  if (!path || !current()) return;
  const state = deps.store.getState();
  const outcome = await addFolder({ machineId: identity.machineId, path },
    { projects: [...state.projects.values()], org: state.org, workspaceId: state.active.workspaceId }, deps.controller, async () => false);
  if (!current()) return;
  if (outcome.kind === "cancelled") throw new Error("Directory registration cancelled");
  if (outcome.kind === "added" && !isUnderRoot(outcome.path, path)) {
    const result = await requirePluginHostRuntime().call({ ...identity, sessionId: undefined, workspacePath: outcome.path },
      "directory.resolve", { path }) as GodotPlayEnvelope<{ path: string }>;
    if (!current()) return;
    if (!result.ok) throw new Error("Could not resolve the selected directory");
    path = result.value.path;
  }
  // Registration may resolve to a Git root. Keep the exact chosen Godot subdirectory.
  const opened = await openPlugin(deps, { pluginId: "cadre.godot-play", contributionId: "cadre.godot-play.editor", title: "Godot Play" },
    { machineId: identity.machineId, workspacePath: path }, { contextId: "local", stillWanted: current });
  if (opened !== "opened" && current()) throw new Error("Could not open the selected directory");
}
