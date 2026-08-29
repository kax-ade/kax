import { useShallow } from "zustand/react/shallow";
import type { SessionSummary } from "@cadre/protocol";
import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";

function folderName(p: string): string {
  return p.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || p;
}

export function WorktreeHeader({ session }: { session: SessionSummary }) {
  const project = useSessionState((s) => (session.projectId ? s.projects.get(session.projectId) : undefined));
  const worktree = useSessionState(useShallow((s) => {
    if (!session.worktreeId || !session.projectId) return undefined;
    return s.worktrees.get(session.projectId)?.find((w) => w.worktreeId === session.worktreeId);
  }));
  const liveStatus = useSessionState((s) => (session.worktreeId ? s.worktreeStatuses.get(session.worktreeId) : undefined));
  const status = liveStatus ?? worktree?.status;

  if (!project || !worktree) {
    return (
      <div className="flex items-baseline gap-2 px-2 py-1" title={session.cwd}>
        <span className="shrink-0 text-xs font-medium text-foreground">{folderName(session.cwd)}</span>
        <span className="truncate text-[10px] text-muted-foreground">{session.cwd}</span>
      </div>
    );
  }

  const showStatus = project.vcs.capabilities.fileStatus && status;

  return (
    <div className="px-2 py-1">
      <div className="flex items-center gap-2">
        <span className="text-[10px] uppercase text-muted-foreground">{project.vcs.refKind}</span>
        <span className="truncate text-xs font-medium">{worktree.ref}</span>
        {showStatus ? (
          <span
            className={cn(
              "ml-auto rounded px-1 text-[10px]",
              status.state === "dirty" && "bg-amber-500/20 text-amber-700",
              status.state === "conflict" && "bg-destructive/10 text-destructive",
              // `text-foreground`, not `text-muted-foreground`: #513 moved `--muted` a measured step
              // off the card, and `--muted-foreground` on that fill is 3.88 — under the body-text
              // floor at this size. The pill is secondary because of its *fill*, which is the whole
              // point of giving it one. Its two neighbours above already carry their own text colour.
              status.state === "clean" && "bg-muted text-foreground",
            )}
          >
            {status.state}{status.changedFiles > 0 ? ` ${status.changedFiles}` : ""}
          </span>
        ) : null}
      </div>
      <div className="flex items-baseline gap-2 text-[10px] text-muted-foreground">
        <span className="truncate">{project.name}</span>
        <span className="truncate">{session.cwd}</span>
      </div>
    </div>
  );
}
