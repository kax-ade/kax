import { useState, type ReactNode } from "react";
import { ChevronDown, FileMinus2, FilePenLine, FilePlus2, LoaderCircle, PanelRight } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { displayPath, splitDisplayPath, type ToolFileEdit } from "../../diff/fileEdits.js";
import { useOptionalSessionState } from "../../react/context.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";
import { useAnchoredToggle } from "../transcript/useAnchoredToggle.js";
import { useTranscriptSessionId } from "../transcript/transcriptSession.js";
import type { ToolCallView, ToolRowExtension } from "../transcript/toolRowSlots.js";
import { openReview } from "../openReview.js";
import { DiffBlock } from "./DiffBlock.js";
import { DiffCounts } from "./DiffCounts.js";
import { useCallEdits } from "./toolRowDiff.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";

/** Recognized edits have one independently expandable row per file, with the diff as their body. */
export function FileToolCall({ call, fallback, batchFailure, extras = [] }: { call: ToolCallView; fallback: ReactNode; batchFailure?: string; extras?: readonly ToolRowExtension[] }) {
  const { sessionId, edits } = useCallEdits(call);
  const transcriptId = useTranscriptSessionId();
  const cwd = useOptionalSessionState((state) => transcriptId === undefined ? undefined : state.sessions.get(transcriptId)?.cwd, undefined);
  if (edits.length === 0) return fallback;
  return (
    <div data-tool-call={call.toolName} data-tool-kind="edit" data-tool-state={call.running ? "running" : call.failed ? "failed" : call.sharedOutput ? "finished" : "ok"} className="w-full min-w-0 text-xs leading-relaxed">
      {edits.map((edit, index) => <FileRow key={`${edit.path}:${index}`} edit={edit} call={call} cwd={cwd} sessionId={sessionId} extras={index === 0 ? extras : []} />)}
      {batchFailure !== undefined && <p role="alert" data-tool-batch-failure className="whitespace-pre-wrap px-1 text-destructive [overflow-wrap:anywhere]">{batchFailure}</p>}
    </div>
  );
}

function FileRow({ edit, call, cwd, sessionId, extras }: { edit: ToolFileEdit; call: ToolCallView; cwd: string | undefined; sessionId: string | undefined; extras: readonly ToolRowExtension[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchor = useAnchoredToggle<HTMLButtonElement>();
  const verb = edit.change === "added" ? "created" : edit.change === "deleted" ? "deleted" : "edited";
  const Icon = call.running ? LoaderCircle : edit.change === "added" ? FilePlus2 : edit.change === "deleted" ? FileMinus2 : FilePenLine;
  const lines = edit.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
  const { dir, name } = splitDisplayPath(displayPath(edit.path, cwd));
  return (
    <div data-tool-file-row={edit.path} className="min-w-0">
      <div className="flex min-w-0 items-center gap-1">
        <button type="button" ref={anchor.ref} data-tool-toggle={open} aria-expanded={open}
          onClick={() => anchor.hold(() => setOpen((was) => !was))}
          className={cn("group/tool-toggle flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1 py-0.5 text-left text-muted-foreground hover:bg-accent/60 hover:text-foreground", FOCUS_RING_ROW)}>
          <Icon role="presentation" className={cn("h-3.5 w-3.5 shrink-0", call.running && "animate-spin motion-reduce:animate-none")} />
          <span data-tool-activity="edit" className="shrink-0 text-foreground/80">{t(`session.tool.${call.sharedOutput ? "verbAttempted" : call.running ? "verbRunning" : "verb"}.${verb}`)}</span>
          <FilePathTooltip label={edit.path} anchorClassName="min-w-0">
            <span data-tool-target className="truncate">{splitDisplayPath(edit.path).name}</span>
          </FilePathTooltip>
          {call.failed && <span data-tool-failed className="shrink-0 text-destructive opacity-0 group-hover/tool-toggle:opacity-100">{t("session.tool.failed")}</span>}
          <ChevronDown role="presentation" data-tool-chevron className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground/70 opacity-0 group-hover/tool-toggle:opacity-100", !open && "-rotate-90")} />
        </button>
        <div data-tool-header-actions className="flex shrink-0 items-center gap-0.5">
        {!open && edit.status === "applied" && !call.sharedOutput && <DiffCounts added={edit.stats.added} removed={edit.stats.removed} className="shrink-0 text-2xs" />}
        {sessionId !== undefined && call.toolCallId !== undefined && <Tooltip label={t("session.review.openDiff")}><button type="button"
          data-tool-open-diff
          onClick={() => void openReview(sessionId, { kind: "tool", toolCallId: call.toolCallId! }, edit.path)}
          className={cn("flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground", FOCUS_RING_ROW)}>
          <PanelRight role="presentation" className="h-3.5 w-3.5" />
          <span className="sr-only">{t("session.review.openDiff")}</span>
        </button></Tooltip>}
        {extras.map((extension) => {
          const Actions = extension.HeaderActions;
          return Actions ? <Actions key={extension.id} call={call} /> : null;
        })}
        </div>
      </div>
      <DisclosureBody open={open}><div data-tool-diff data-tool-diff-file={edit.path} className="mb-1.5 mt-1 min-w-0 overflow-hidden">
        <div data-tool-diff-frame className="overflow-hidden rounded-sm border border-border bg-background">
          <div data-tool-diff-heading className="flex min-w-0 items-center gap-2 border-b border-divider px-2 py-1 text-xs">
            <FilePathTooltip label={edit.path} anchorClassName="min-w-0 flex-1">
              <span className="truncate font-mono"><span className="text-muted-foreground">{dir}</span>{name}</span>
            </FilePathTooltip>
            <DiffCounts added={edit.stats.added} removed={edit.stats.removed} className="shrink-0" />
          </div>
          {edit.rewritten && <p className="px-2 py-1 text-warn">{t("session.review.rewritten")}</p>}
          {edit.oldPath !== undefined && <FilePathTooltip label={edit.oldPath}><span className="px-2 py-1 text-warn">{t("session.review.renamedFrom", { path: splitDisplayPath(displayPath(edit.oldPath, cwd)).name })}</span></FilePathTooltip>}
          {edit.status !== "applied" && <p role={call.failed ? "alert" : "status"} className="px-2 py-1 text-muted-foreground">{t(call.failed ? "session.review.toolFailed" : "session.review.toolPending")}</p>}
          {call.failed && call.output && <p role="alert" className="whitespace-pre-wrap px-2 py-1 text-destructive [overflow-wrap:anywhere]">{call.output}</p>}
          {edit.binary ? <p className="px-2 py-1 text-muted-foreground">{t("session.review.binary")}</p>
            : lines === 0 ? <p className="px-2 py-1 text-muted-foreground">{t("session.review.noLines")}</p>
              : <DiffBlock path={edit.path} edits={[edit]} maxRows={60} context={2} />}
        </div>
        {extras.map((extension) => {
          const Body = extension.Body;
          return Body ? <Body key={extension.id} call={call} /> : null;
        })}
      </div></DisclosureBody>
    </div>
  );
}
