import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { FOCUS_RING } from "./ui/focus.js";

/**
 * The header's worktree actions. They used to be outlined, and this row is otherwise nothing but
 * 10px muted metadata - the ref, the vendor - so dropping the outline and leaving them bare would
 * have made three controls look like two more labels. They take a resting fill instead, the same
 * one `ui/button.tsx`'s outline variant now takes, and the foreground colour that separates a thing
 * you can press from a thing that merely says something.
 */
const HEADER_ACTION =
  "rounded bg-accent px-2 py-0.5 text-[10px] text-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)]";

export function SessionHeader({ session }: { session: SessionSummary }) {
  const t = useT();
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
    <div className="flex items-center gap-2 px-3 py-1">
      <input
        aria-label={t("session.sessionHeader.nameAria")}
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
          className={HEADER_ACTION}
          onClick={() => controller.mergeWorktree(worktree.worktreeId)}
        >
          {t("session.sessionHeader.merge")}
        </button>
      ) : null}
      {isVcs && worktree && !worktree.isPrimary ? (
        <button
          className={HEADER_ACTION}
          onClick={() => controller.removeWorktree(worktree.worktreeId)}
        >
          {t("session.sessionHeader.discard")}
        </button>
      ) : null}
      {isVcs && worktree ? (
        <button
          className={HEADER_ACTION}
          onClick={() => controller.openReview(worktree.worktreeId)}
        >
          {t("session.sessionHeader.openReview")}
        </button>
      ) : null}
    </div>
  );
}
