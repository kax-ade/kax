import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { FOCUS_RING } from "./ui/focus.js";

export function SessionHeader({ session }: { session: SessionSummary }) {
  const controller = useController();
  const project = useSessionState((s) => (session.projectId ? s.projects.get(session.projectId) : undefined));
  const worktree = useSessionState(useShallow((s) => {
    if (!session.worktreeId || !session.projectId) return undefined;
    return s.worktrees.get(session.projectId)?.find((w) => w.worktreeId === session.worktreeId);
  }));
  const [name, setName] = useState(session.name);
  useEffect(() => setName(session.name), [session.name]);

  function commitRename() {
    const next = name.trim();
    if (next.length === 0 || next === session.name) {
      setName(session.name);
      return;
    }
    controller.renameSession(session.sessionId, next);
  }

  const isVcs = !!project && project.vcs.capabilities.isolation !== "none" && !!worktree;

  return (
    <div className="flex items-center gap-2 border-b border-border px-3 py-1">
      <input
        aria-label="session name"
        className={`min-w-0 flex-1 bg-transparent text-sm font-medium focus:underline ${FOCUS_RING}`}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={commitRename}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
      {isVcs && worktree ? (
        <span className="shrink-0 text-[10px] text-muted-foreground">
          {project.vcs.refKind} {worktree.ref}
        </span>
      ) : null}
      <span className="shrink-0 text-[10px] text-muted-foreground">{session.vendor}</span>
      {isVcs && worktree && project.vcs.capabilities.merge ? (
        <button
          className="rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
          onClick={() => controller.mergeWorktree(worktree.worktreeId)}
        >
          Merge
        </button>
      ) : null}
      {isVcs && worktree && !worktree.isPrimary ? (
        <button
          className="rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
          onClick={() => controller.removeWorktree(worktree.worktreeId)}
        >
          Discard
        </button>
      ) : null}
      {isVcs && worktree ? (
        <button
          className="rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
          onClick={() => controller.openReview(worktree.worktreeId)}
        >
          Open Review
        </button>
      ) : null}
    </div>
  );
}
