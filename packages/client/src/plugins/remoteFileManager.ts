import type { MachinePluginStateMsg } from "@cadre/protocol";
import type { SessionState } from "../store/store.js";

export const REMOTE_FILES_ID = "cadre.remote-file-manager";
export const REMOTE_FILES_EDITOR = "cadre.remote-file-manager.editor";

export function remoteFilesEnabled(state: SessionState, machineId: string): boolean {
  const machine = state.machines.get(machineId);
  const plugin: MachinePluginStateMsg | undefined = machine?.plugins?.find(item => item.manifest.id === REMOTE_FILES_ID);
  return state.installedPlugins?.includes(REMOTE_FILES_ID) === true
    && !state.disabledAppPlugins?.includes(REMOTE_FILES_ID)
    && machine?.online === true && plugin?.enabled === true && !plugin.blocked?.length
    && plugin.manifest.contributions.some(item => item.kind === "editor" && item.id === REMOTE_FILES_EDITOR);
}
