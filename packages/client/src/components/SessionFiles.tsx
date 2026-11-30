import { useMemo, useState } from "react";
import { isUnderRoot, usesWindowsPaths } from "@cadre/protocol";
import { FileManager } from "#bundled-plugins/fileManager";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { REMOTE_FILES_EDITOR, REMOTE_FILES_ID, remoteFilesEnabled } from "../plugins/remoteFileManager.js";
import type { PluginFrameTarget } from "../workbench/pluginPane.js";
import { openFilePath } from "./openFilePath.js";

export function sessionFilesHosted(target: Pick<PluginFrameTarget, "pluginId" | "contributionId">): boolean {
  return target.pluginId === REMOTE_FILES_ID && target.contributionId === REMOTE_FILES_EDITOR;
}

export function SessionFiles({ target }: { target: PluginFrameTarget }) {
  const t = useT();
  const controller = useController();
  const { machineId, sessionId, contextId, workspacePath } = target;
  const root = useSessionState(state => {
    if (!machineId || contextId !== state.active.contextId || !remoteFilesEnabled(state, machineId)) return undefined;
    const session = sessionId ? state.sessions.get(sessionId) : undefined;
    if (sessionId) return session?.machineId === machineId ? session.cwd : undefined;
    if (workspacePath && (
      [...state.projects.values()].some(project => project.machineId === machineId && isUnderRoot(project.path, workspacePath))
      || [...state.sessions.values()].some(candidate => candidate.machineId === machineId && candidate.cwd === workspacePath)
    )) return workspacePath;
  });
  const windows = useSessionState(state => usesWindowsPaths(machineId ? state.machines.get(machineId)?.pathStyle : undefined, root ?? ""));
  if (!FileManager || !machineId || !root?.trim()) {
    return <p className="grid h-full place-items-center px-4 text-center text-sm text-muted-foreground">{t("session.sessionHeader.filesUnavailable")}</p>;
  }
  return <WorkspaceFiles key={JSON.stringify([contextId, machineId, sessionId, root, windows])} machineId={machineId}
    root={root} windows={windows} controller={controller} />;
}

function WorkspaceFiles({ machineId, root, windows, controller }: {
  machineId: string; root: string; windows: boolean; controller: ReturnType<typeof useController>;
}) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  const provider = useMemo(() => ({
    async list(path: string, signal?: AbortSignal) {
      const answer = await controller.browseDir(machineId, path, { signal, stat: true });
      // This is a navigation boundary, not authorization. The daemon still checks every request.
      const parent = answer.parent;
      const comparable = (value: string) => windows ? value.toLowerCase() : value;
      return { ...answer, parent: parent && isUnderRoot(comparable(root), comparable(parent)) ? parent : null };
    },
  }), [controller, machineId, root, windows]);
  if (!FileManager) return null;
  return <div className="flex h-full min-w-0 flex-col">
    {failed && <p role="alert" className="shrink-0 px-3 py-2 text-sm text-destructive">{t("session.sessionHeader.filesOpenFailed")}</p>}
    <div className="min-h-0 flex-1">
      <FileManager provider={provider} initialPath={root} rootPath={root} mode="browse" title={t("session.sessionHeader.files")}
        onOpen={entry => { setFailed(false); void openFilePath(machineId, entry.path).catch(() => setFailed(true)); }} />
    </div>
  </div>;
}
