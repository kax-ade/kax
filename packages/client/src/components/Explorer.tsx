import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import type { FileEntryStatus, SessionSummary } from "@cadre/protocol";
import type { DockController } from "../dock/controller.js";
import { createLocalFileSystem } from "../fs/local.js";
import { useSessionState } from "../react/context.js";
import { FileTree } from "./FileTree.js";

function folderName(p: string): string {
  return p.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || p;
}

export function Explorer({ session, dock }: { session: SessionSummary; dock: DockController | null }) {
  const project = useSessionState((s) => (session.projectId ? s.projects.get(session.projectId) : undefined));
  const worktreeFiles = useSessionState(useShallow((s) => (session.worktreeId ? s.worktreeFiles.get(session.worktreeId) : undefined)));
  // The FileSystem instance is tied to the session root; changing cwd should remount the tree.
  const fs = useMemo(() => createLocalFileSystem(session.cwd), [session.cwd]);
  const showStatus = !!project && project.vcs.capabilities.fileStatus;
  const fileStatuses = useMemo(() => {
    if (!showStatus || !worktreeFiles) return undefined;
    const statuses = new Map<string, FileEntryStatus>();
    for (const entry of worktreeFiles) statuses.set(entry.path, entry.status);
    return statuses;
  }, [showStatus, worktreeFiles]);

  return (
    <div className="scrollbar-monaco w-60 shrink-0 overflow-y-auto border-r border-border bg-card">
      <div className="flex items-baseline gap-2 px-2 py-1" title={session.cwd}>
        <span className="shrink-0 text-xs font-medium text-foreground">{folderName(session.cwd)}</span>
        <span className="truncate text-[10px] text-muted-foreground">{session.cwd}</span>
      </div>
      <FileTree
        fs={fs}
        root={session.cwd}
        fileStatuses={fileStatuses}
        onOpenFile={(p) => dock?.openFile(session.sessionId, p)}
      />
    </div>
  );
}
