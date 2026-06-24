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

export function DiffSummary({ worktreeId }: { worktreeId: string }) {
  const files = useSessionState(useShallow((s) => s.worktreeFiles.get(worktreeId) ?? []));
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
