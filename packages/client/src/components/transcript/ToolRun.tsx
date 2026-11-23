import { useId, type ReactNode } from "react";
import { ChevronDown, Layers, LoaderCircle, SquareTerminal } from "lucide-react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { toolRunSlot } from "../../store/roundMemory.js";
import { useRoundState } from "./Round.js";
import { formatRunSummary } from "./runSummary.js";
import type { RunSummary } from "./tool-kind.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";
import { useRoundExpansion } from "./useRoundExpansion.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";

/**
 * A run of consecutive tool calls: Codex's "Ran commands" group (#1029).
 *
 * `planAgentRun` decides what a run is; this draws it. The unit that matters to a reader is *the
 * burst* — "it ran a few commands" — not the twelve calls, so a burst folds under one quiet line in
 * the same voice as a call's own: an icon, a summary of what it did — "Ran 3 commands", "Edited 2
 * files", or "Ran 3 commands, edited 2 files" for a mixed burst (#1094, see `formatRunSummary`) — and
 * a chevron.
 *
 * # A run of one operation has no group header
 *
 * It is already one line — the call's own header — and wrapping that in a second line that says
 * "Ran 1 command" would be two rows saying one thing. So a lone call is drawn bare, and the wrapper
 * `div` is still here: a call that becomes the first of two as the next one streams in keeps its DOM
 * parent, and with it its open/closed state (`planAgentRun` explains why that matters). The header
 * appears above it; nothing below it remounts. A single wrapper holding several operations is a
 * group too, because it renders several independent rows.
 *
 * The call's own header and this one share a left edge and an icon column, so a lone call and a group
 * line up down the transcript — and both now sit on the same edge as the agent's prose (#1094).
 *
 * # Its default follows its own calls
 *
 * Open while any of its calls is still running, because then they are what the reader is watching;
 * **collapsed once the group has finished**, even while the round goes on to other work — a finished
 * burst is one line, "Ran 3 commands", not the twelve calls under it. "Finished" means its calls are
 * done *and* something has come after it, or the round has ended: the round's latest group stays open
 * between two calls of one burst, so it does not fold and reopen as the next call streams in. That holds for the run
 * that is a round's last act too: it is still drawn with the round folded, as its one header line.
 * The reader's own toggle overrides the default and is remembered, keyed on the run's **first call
 * id** (see `toolRunSlot`).
 */
export function ToolRun({
  toolCallId,
  sessionId,
  summary,
  latest = false,
  children,
}: {
  /** The run's first call's id — its identity for the remembered fold. */
  toolCallId: string;
  sessionId: string;
  /** Counts and states of the calls under it. See `summarizeRun`. */
  summary: RunSummary;
  /** The last thing in its round so far, so a running round may still add a call to it. */
  latest?: boolean;
  /** The calls, drawn only while the run is open. */
  children: ReactNode;
}) {
  const tr = useT();
  const countDescriptionId = useId();
  const { running, settled, vendor } = useRoundState();
  const { count, allShell, failed } = summary;
  const inFlight = summary.inFlight && (running || settled !== true);
  // Only the *collapsed header* is summarised; the calls under it keep their own per-call verbs.
  const grouped = count > 1;
  const { expanded, toggle } = useRoundExpansion(toolRunSlot(sessionId, toolCallId), inFlight || (running && latest));
  // Twenty calls unfolding below this row used to shove it off the top of the pane; the header holds
  // still instead. See {@link useAnchoredToggle}.
  const anchor = useAnchoredToggle<HTMLButtonElement>();
  const open = !grouped || expanded;

  // "Ran 3 commands", "Edited 2 files", "Ran 3 commands, edited 2 files" — see `formatRunSummary`.
  const commandGroup = vendor === "codex" && allShell && grouped;
  const compactLabel = commandGroup && !inFlight ? tr("session.tool.ranCommandGroup") : undefined;
  const detailedLabel = formatRunSummary(tr, { ...summary, inFlight });
  const Icon = inFlight ? LoaderCircle : allShell ? SquareTerminal : Layers;

  return (
    <div
      data-tool-run={toolCallId}
      data-tool-run-grouped={grouped ? "" : undefined}
      // On the paragraph's own left edge, with the indent gone (#1094). `w-full` because the message
      // column is `items-start` and would otherwise shrink this to its own headline; the four pixels
      // that put the header's icon level with a paragraph's text come from the button's own `px-1`.
      // See `BAND_MEASURE` in parts.tsx.
      className="w-full min-w-0 max-w-full text-xs leading-relaxed"
    >
      {grouped ? (
        <button
          type="button"
          data-tool-toggle={expanded}
          aria-expanded={expanded}
          aria-label={compactLabel}
          aria-describedby={compactLabel ? countDescriptionId : undefined}
          ref={anchor.ref}
          onClick={() => anchor.hold(toggle)}
          className={cn(
            "group/tool-toggle flex w-full min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 text-left text-muted-foreground",
            "hover:bg-accent/60 hover:text-foreground",
            FOCUS_RING_ROW,
          )}
        >
          <Icon
            role="presentation"
            data-tool-spinner={inFlight ? "" : undefined}
            className={cn(
              "h-3.5 w-3.5 shrink-0",
              inFlight ? "animate-spin motion-reduce:animate-none" : "opacity-80",
            )}
          />
          {compactLabel ? (
            <span className="grid min-w-0">
              <span data-tool-run-label aria-hidden="true" className="col-start-1 row-start-1 truncate group-hover/tool-toggle:invisible group-focus-visible/tool-toggle:invisible">{compactLabel}</span>
              <span id={countDescriptionId} aria-hidden="true" className="invisible col-start-1 row-start-1 truncate text-primary-ink group-hover/tool-toggle:visible group-focus-visible/tool-toggle:visible">{detailedLabel}</span>
            </span>
          ) : (
            <span data-tool-run-label className="min-w-0 truncate group-hover/tool-toggle:text-primary-ink group-focus-visible/tool-toggle:text-primary-ink">{detailedLabel}</span>
          )}
          {failed ? (
            <span data-tool-run-failed className="shrink-0 text-destructive opacity-0 group-hover/tool-toggle:opacity-100">{`· ${tr("session.round.someFailed")}`}</span>
          ) : null}
          <ChevronDown
            role="presentation"
            data-tool-chevron
            className={cn(
              "h-3.5 w-3.5 shrink-0 transition-transform group-hover/tool-toggle:opacity-60 motion-reduce:transition-none",
              commandGroup ? "opacity-60" : "opacity-0 group-focus-visible/tool-toggle:opacity-60",
              expanded ? undefined : "-rotate-90",
            )}
          />
          <span className="flex-1" />
        </button>
      ) : null}
      {/*
        Unmounted rather than hidden when closed: a run can hold twenty calls, each with its own
        output, and a `hidden` subtree is still all of that DOM. The wrapper itself is present in both
        states, so a call keeps its ancestry as the run grows past one.
      */}
      {open ? (
        <div className={cn("min-w-0", grouped && "flex flex-col", commandGroup && "scrollbar-monaco max-h-64 overflow-y-auto")}>
          {children}
        </div>
      ) : null}
    </div>
  );
}
