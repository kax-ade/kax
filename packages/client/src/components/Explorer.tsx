import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { FileEntryStatus, SessionSummary } from "@cadre/protocol";
import type { DockController } from "../dock/controller.js";
import type { FileSystem } from "../fs/types.js";
import { usePlatform } from "../platform/context.js";
import { useSessionState } from "../react/context.js";
import { FileTree } from "./FileTree.js";
import { WorktreeHeader } from "./WorktreeHeader.js";

export function Explorer({ session, dock }: { session: SessionSummary; dock: DockController | null }) {
  const platform = usePlatform();
  const project = useSessionState((s) => (session.projectId ? s.projects.get(session.projectId) : undefined));
  const worktreeFiles = useSessionState(useShallow((s) => (session.worktreeId ? s.worktreeFiles.get(session.worktreeId) : undefined)));
  const [fs, setFs] = useState<FileSystem | null>(null);
  // The FileSystem instance is tied to the session root; changing cwd should remount the tree.
  useEffect(() => {
    let alive = true;
    setFs(null);
    platform.createLocalFileSystem(session.cwd)
      .then((next) => { if (alive) setFs(next); })
      .catch(() => { if (alive) setFs(null); });
    return () => { alive = false; };
  }, [platform, session.cwd]);
  const showStatus = !!project && project.vcs.capabilities.fileStatus;
  const fileStatuses = useMemo(() => {
    if (!showStatus || !worktreeFiles) return undefined;
    const statuses = new Map<string, FileEntryStatus>();
    for (const entry of worktreeFiles) statuses.set(entry.path, entry.status);
    return statuses;
  }, [showStatus, worktreeFiles]);

  return (
    <div className="scrollbar-monaco w-60 shrink-0 overflow-y-auto border-r border-border bg-card">
      <WorktreeHeader session={session} />
      {fs ? (
        <FileTree
          fs={fs}
          root={session.cwd}
          fileStatuses={fileStatuses}
          onOpenFile={(p) => dock?.openFile(session.sessionId, p)}
        />
      ) : (
        <div className="p-3 text-xs text-muted-foreground">Local file access unavailable.</div>
      )}
    </div>
  );
}
