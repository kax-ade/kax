import { useShallow } from "zustand/react/shallow";
import type { FileEntryStatus } from "@cadre/protocol";
import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";

const STATUS_LETTER: Record<FileEntryStatus, string> = {
  modified: "M",
  added: "A",
  untracked: "?",
  deleted: "D",
  renamed: "R",
  conflicted: "U",
  clean: " ",
};

const STATUS_CLASS: Record<FileEntryStatus, string> = {
  modified: "text-amber-600",
  added: "text-emerald-600",
  untracked: "text-muted-foreground",
  deleted: "text-destructive",
  renamed: "text-emerald-600",
  conflicted: "text-destructive",
  clean: "",
};

/**
 * The file status of one worktree - and, when there is none, which of the two reasons applies.
 *
 * `worktreeFiles` is written by an inbound `worktree.status` event and nothing else, and no client
 * code asks for one. So "the map has no entry" is overwhelmingly the *normal* state of a freshly
 * opened diff tab, and it is not the same fact as "the daemon told us the worktree is clean":
 * collapsing the two reported a worktree with twenty modified files as clean, confidently, which is
 * the one answer a diff view must never give. An absent entry says only that nobody has told us
 * yet.
 */
export function DiffSummary({ worktreeId }: { worktreeId: string }) {
  const files = useSessionState(useShallow((s) => s.worktreeFiles.get(worktreeId)));
  if (files === undefined) {
    return (
      <div aria-label="file status unknown" className="p-3 text-xs text-muted-foreground">
        No file status for this worktree yet. The daemon reports it when the worktree changes; until
        it does, this tab cannot say whether there are changes.
      </div>
    );
  }
  if (files.length === 0) {
    return <div className="p-3 text-xs text-muted-foreground">No changes - worktree is clean.</div>;
  }
  return (
    <ul className="overflow-y-auto p-2 font-mono text-xs">
      {files.map((entry) => (
        <li key={entry.path} className="flex items-center gap-2 px-1 py-0.5">
          <span aria-label={`${entry.status} ${entry.path}`} className={cn("w-4", STATUS_CLASS[entry.status])}>
            {STATUS_LETTER[entry.status]}
          </span>
          <span className="truncate">{entry.path}</span>
        </li>
      ))}
    </ul>
  );
}
