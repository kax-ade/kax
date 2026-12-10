/**
 * The two diffs on an edit tool's row (#1028): an inline diff inside the open card, and an "Open
 * diff" button on the header that opens the Review tab scoped to that one call.
 *
 * Plugged into the tool row through its two slots (`transcript/toolRowSlots.tsx`) rather than by
 * editing the row. The inline diff `replacesInput`: it *is* the `Edit` input, shown properly, so the
 * raw JSON is left out - and when a call's input yields no diff at all (a shape this build cannot
 * read), the body prints that input itself, so nothing the row used to show is lost.
 */

import { useMemo } from "react";
import { PanelRight } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING } from "../ui/focus.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";
import { useOptionalSessionState } from "../../react/context.js";
import type { ToolCallView, ToolRowExtension } from "../transcript/toolRowSlots.js";
import { useTranscriptSessionId } from "../transcript/transcriptSession.js";
import { displayPath, editsOfToolCall, isEditToolName, splitDisplayPath, type ToolFileEdit } from "../../diff/fileEdits.js";
import { openReview } from "../openReview.js";
import { DiffBlock } from "./DiffBlock.js";
import { DiffCounts } from "./DiffCounts.js";
import { useSessionEdits } from "./useSessionEdits.js";
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";

/** Rows an inline diff mounts before "show more": a tool card is a glance, the Review is the read. */
const INLINE_ROWS = 60;

/** This call's edits: the session's reading when there is one (it has the result's patch), else the row's own. */
export function useCallEdits(call: ToolCallView): { sessionId: string | undefined; edits: readonly ToolFileEdit[] } {
  const sessionId = useTranscriptSessionId();
  const session = useSessionEdits(sessionId ?? "");
  const fromSession = call.toolCallId === undefined ? undefined : session.byToolCall.get(call.toolCallId);
  const fromView = useMemo(
    () =>
      fromSession !== undefined || call.toolCallId === undefined
        ? []
        : editsOfToolCall(
            call.toolCallId,
            call.toolName,
            call.input,
            // What the row knows of the result: enough to tell applied from failed, and a Write that
            // created its file from one that overwrote it.
            call.running ? undefined : {
              ...(typeof call.result === "object" && call.result !== null && !Array.isArray(call.result) ? call.result : {}),
              output: call.output,
              isError: call.failed,
            },
          ),
    [fromSession, call.toolCallId, call.toolName, call.input, call.running, call.result, call.output, call.failed],
  );
  return { sessionId: fromSession !== undefined ? sessionId : undefined, edits: fromSession ?? fromView };
}

function ToolDiffBody({ call }: { call: ToolCallView }) {
  const t = useT();
  const { sessionId, edits } = useCallEdits(call);
  const cwd = useOptionalSessionState((s) => (sessionId ? s.sessions.get(sessionId)?.cwd : undefined), undefined);
  if (edits.length === 0) {
    // Nothing readable as a diff: show the input as the row would have, rather than nothing.
    return (
      <pre className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{JSON.stringify(call.input, null, 2)}</pre>
    );
  }
  const unapplied = edits.find((edit) => edit.status !== "applied")?.status;
  return (
    <div data-tool-diff="" className="space-y-2 font-sans">
      {unapplied !== undefined && (
        <p role="status" className="text-xs text-warn">
          {unapplied === "failed" ? t("session.review.toolFailed") : t("session.review.toolPending")}
        </p>
      )}
      {edits.map((edit, i) => {
        const { name } = splitDisplayPath(edit.path);
        const lines = edit.hunks.reduce((n, hunk) => n + hunk.lines.length, 0);
        // A heading wherever the card's own does not already name this file: several files, a
        // rename, a create or delete, or a call (Codex `fileChange`) whose card names no file.
        const heading = edits.length > 1 || edit.change !== "modified" || edit.rewritten === true || call.filePath === undefined || call.filePath !== edit.path;
        return (
          <div key={`${edit.path}:${i}`} data-tool-diff-file={edit.path} className="overflow-hidden rounded-sm border border-border bg-background">
            {heading && (
              <div className="flex items-center gap-2 border-b border-divider px-2 py-1 text-xs">
                <FilePathTooltip label={edit.path} anchorClassName="min-w-0 flex-1">
                  <span className="truncate font-mono">{name}</span>
                </FilePathTooltip>
                <ChangeLabel edit={edit} cwd={cwd} />
                <DiffCounts added={edit.stats.added} removed={edit.stats.removed} className="shrink-0" />
              </div>
            )}
            {edit.binary ? (
              <p className="px-2 py-1 text-xs text-muted-foreground">{t("session.review.binary")}</p>
            ) : lines === 0 ? (
              <p className="px-2 py-1 text-xs text-muted-foreground">{t("session.review.noLines")}</p>
            ) : (
              <DiffBlock path={edit.path} edits={[edit]} maxRows={INLINE_ROWS} context={2} />
            )}
          </div>
        );
      })}
    </div>
  );
}

function ChangeLabel({ edit, cwd }: { edit: ToolFileEdit; cwd: string | undefined }) {
  const t = useT();
  if (edit.change === "modified") {
    return edit.rewritten ? <span className="max-w-40 shrink truncate text-warn">{t("session.review.rewritten")}</span> : null;
  }
  const label =
    edit.change === "added"
      ? t("session.review.added")
      : edit.change === "deleted"
        ? t("session.review.deleted")
        : t("session.review.renamedFrom", { path: edit.oldPath ? displayPath(edit.oldPath, cwd) : "" });
  const tone = edit.change === "added" ? "text-ok" : edit.change === "deleted" ? "text-destructive" : "text-warn";
  return (
    <Tooltip label={label} anchorClassName="min-w-0 max-w-40 shrink">
      <span className={cn("min-w-0 truncate", tone)}>
        {label}
      </span>
    </Tooltip>
  );
}

function OpenDiffAction({ call }: { call: ToolCallView }) {
  const t = useT();
  const { sessionId, edits } = useCallEdits(call);
  // Only where there is a Review to open: a session behind the row, and something to show in it.
  if (sessionId === undefined || call.toolCallId === undefined || edits.length === 0) return null;
  const toolCallId = call.toolCallId;
  // Counts only for what was applied: a refused or unanswered edit changed nothing yet.
  const applied = edits.every((e) => e.status === "applied");
  const total = edits.reduce((sum, e) => ({ added: sum.added + e.stats.added, removed: sum.removed + e.stats.removed }), { added: 0, removed: 0 });
  return (
    <span className="flex items-center gap-1.5">
      {applied && <DiffCounts added={total.added} removed={total.removed} className="text-2xs" />}
      <Tooltip label={t("session.review.openDiff")}><button
        type="button"
        data-tool-open-diff=""
        onClick={() => void openReview(sessionId, { kind: "tool", toolCallId })}
        className={cn("rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground", HIT_TARGET_24, FOCUS_RING)}
      >
        <PanelRight role="presentation" className="h-3.5 w-3.5" />
        <span className="sr-only">{t("session.review.openDiff")}</span>
      </button></Tooltip>
    </span>
  );
}

const isWriteTool = (name: string): boolean => name === "Write" || name === "write_file" || name === "write_to_file";

/** Every edit call but `Write` / `write_file`: the diff *is* the input, shown properly. */
export const TOOL_ROW_DIFF: ToolRowExtension = {
  id: "diff",
  matches: (call) => !isWriteTool(call.toolName) && isEditToolName(call.toolName),
  Body: ToolDiffBody,
  replacesInput: true,
  HeaderActions: OpenDiffAction,
};

/**
 * `Write` / `write_file`, which keeps its input: a whole file's contents, of which a patch shows
 * only the changed region, so replacing the input would put the rest of the file out of reach.
 */
export const TOOL_ROW_WRITE_DIFF: ToolRowExtension = {
  id: "diff-write",
  matches: (call) => isWriteTool(call.toolName),
  Body: ToolDiffBody,
  replacesInput: false,
  HeaderActions: OpenDiffAction,
};
