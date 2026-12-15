import type { SessionState } from "../store/store.js";
import { hasRemoteFilesEditor, REMOTE_FILES_ID } from "./remoteFilesEditor.js";

export { REMOTE_FILES_ID, REMOTE_FILES_EDITOR } from "./remoteFilesEditor.js";

export function remoteFilesEnabled(state: SessionState, machineId: string): boolean {
  const machine = state.machines.get(machineId);
  return state.installedPlugins?.includes(REMOTE_FILES_ID) === true
    && !state.disabledAppPlugins?.includes(REMOTE_FILES_ID)
    && machine?.online === true && hasRemoteFilesEditor(machine.plugins);
}
