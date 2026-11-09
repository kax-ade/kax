import { useShallow } from "zustand/react/shallow";
import type { FileEntryStatus } from "@cadre/protocol";
import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";

/** The tab badges' letters (`workbench/fileDecorations.ts`), so a file reads the same in both. */
const STATUS_LETTER: Record<FileEntryStatus, string> = {
  modified: "M",
  added: "A",
  untracked: "U",
  deleted: "D",
  renamed: "R",
  conflicted: "!",
  ignored: "I",
  clean: " ",
};

const STATUS_CLASS: Record<FileEntryStatus, string> = {
  modified: "text-warn",
  added: "text-ok",
  untracked: "text-muted-foreground",
  deleted: "text-destructive",
  renamed: "text-ok",
  conflicted: "text-destructive",
  ignored: "text-muted-foreground",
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
  const t = useT();
  const files = useSessionState(useShallow((s) => s.worktreeFiles.get(worktreeId)));
  if (files === undefined) {
    return (
      <div aria-label={t("misc.diffSummary.unknownAria")} className="p-3 text-xs text-muted-foreground">
        {t("misc.diffSummary.unknown")}
      </div>
    );
  }
  if (files.length === 0) {
    return <div className="p-3 text-xs text-muted-foreground">{t("misc.diffSummary.clean")}</div>;
  }
  return (
    <ul className="overflow-y-auto p-2 font-mono text-xs">
      {files.map((entry) => (
        <li key={entry.path} className="flex items-center gap-2 px-1 py-0.5">
          <span aria-label={t("misc.diffSummary.entryAria", { status: entry.status, path: entry.path })} className={cn("w-4", STATUS_CLASS[entry.status])}>
            {STATUS_LETTER[entry.status]}
          </span>
          <span className="min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">{entry.path}</span>
        </li>
      ))}
    </ul>
  );
}
