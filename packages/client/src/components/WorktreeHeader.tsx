import { useShallow } from "zustand/react/shallow";
import type { SessionSummary } from "@cadre/protocol";
import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";
import { FilePathTooltip } from "./ui/tooltip.js";
import { EYEBROW } from "./ui/typography.js";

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
      <div className="flex items-baseline gap-2 px-2 py-1">
        <span className="min-w-0 max-w-[50%] shrink-0 truncate text-xs font-medium text-foreground">{folderName(session.cwd)}</span>
        <FilePathTooltip label={session.cwd} anchorClassName="min-w-0">
          <span className="truncate font-mono text-xs text-muted-foreground">{session.cwd}</span>
        </FilePathTooltip>
      </div>
    );
  }

  const showStatus = project.vcs.capabilities.fileStatus && status;

  return (
    <div className="px-2 py-1">
      <div className="flex items-center gap-2">
        <span className={EYEBROW}>{project.vcs.refKind}</span>
        <span className="truncate text-xs font-medium">{worktree.ref}</span>
        {showStatus ? (
          <span
            className={cn(
              // Never squeezed: the branch name beside it truncates instead, so "dirty 12" stays one line.
              "ml-auto shrink-0 whitespace-nowrap rounded px-1 text-2xs",
              status.state === "dirty" && "bg-warn/15 text-foreground",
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
      <div className="flex items-baseline gap-2 text-2xs text-muted-foreground">
        <span className="truncate">{project.name}</span>
        <FilePathTooltip label={session.cwd} anchorClassName="min-w-0">
          <span className="truncate font-mono text-xs">{session.cwd}</span>
        </FilePathTooltip>
      </div>
    </div>
  );
}
