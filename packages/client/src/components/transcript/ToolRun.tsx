import { useId, type ReactNode } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { toolRunSlot } from "../../store/roundMemory.js";
import { useRoundState } from "./Round.js";
import { useRoundExpansion } from "./useRoundExpansion.js";

/**
 * How many tool names a run's header will print before it gives up and says "…".
 *
 * Three, because the header shares its row with nothing and still has to survive a narrow pane. A run
 * of twenty calls across six kinds of tool is a real shape — a refactor sweep is exactly that — and
 * naming all six turns a one-line summary into a comma-separated inventory that wraps.
 *
 * The cap lives here rather than in `rounds.ts` deliberately: how many fit is a layout question, and
 * a pure module that decided it would leave the renderer unable to tell a three-tool run from a
 * capped six-tool one.
 */
const NAMED_TOOLS = 3;

/**
 * A run of consecutive tool calls, folded into one row.
 *
 * Requirement 6. The unit that matters to a reader is *the burst* — "it did a bunch of greps and
 * edits" — not the twelve individual calls, and twelve rows of machinery between two sentences is
 * what buried the conversation. `planAgentRun` decides what a run is; this draws it.
 *
 * # Its default follows the round
 *
 * Open while the round is running, because then the calls are what the reader is watching; closed
 * once it has finished, at which point the round's own fold has usually hidden the whole thing
 * anyway. The reader's own toggle overrides that and is remembered, through the same store slot a
 * round's choice uses — keyed on the run's **first call id**, which `toolRunSlot` explains is the one
 * stable name a run has.
 *
 * # Why a lone call is never one of these
 *
 * `planAgentRun` never emits a run of one. A disclosure wrapped round a single line adds a click and
 * hides nothing.
 */
export function ToolRun({
  toolCallId,
  sessionId,
  tools,
  count,
  failed,
  children,
}: {
  /** The run's first call's id — its identity for the remembered fold. */
  toolCallId: string;
  sessionId: string;
  /** Every distinct tool name in the run, in first-use order. Capped here for the row. */
  tools: readonly string[];
  /** How many calls, which is not the same as how many names. */
  count: number;
  /** Any call in the run came back as a failure. */
  failed: boolean;
  /** The individual calls, drawn only while the run is open. */
  children: ReactNode;
}) {
  const tr = useT();
  const { running } = useRoundState();
  const { expanded, toggle } = useRoundExpansion(toolRunSlot(sessionId, toolCallId), running);
  const bodyId = useId();

  const named = tools.slice(0, NAMED_TOOLS).join(", ");
  const label = tools.length > NAMED_TOOLS ? `${named}, ${tr("session.round.toolRunMore")}` : named;

  return (
    <div
      data-tool-run={toolCallId}
      // Borrows the tool block's geometry so a run sits exactly where the calls inside it would have:
      // `ml-2` under the agent's column, monospace, and the same measure. See `INDENTED_MEASURE`.
      className="ml-2 max-w-[calc(100%-2.5rem)] font-mono text-xs leading-relaxed"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={toggle}
        className="flex w-full items-start gap-1.5 text-left hover:opacity-80"
      >
        {/* The dot is the run's status, drawn the way `TranscriptToolCall` draws a call's, and
            `aria-hidden` for the same reason: colour alone is the cue a reader who cannot see it does
            not get, so the count beside it carries the words. */}
        <span
          aria-hidden
          className={cn(
            "mt-[0.4em] h-1.5 w-1.5 shrink-0 rounded-full",
            failed ? "bg-destructive" : "bg-muted-foreground/60",
          )}
        />
        <span className="min-w-0 truncate text-foreground">
          {tr("session.round.toolRun", { tools: label })}
          <span className="text-muted-foreground">{` · ${tr("session.round.toolCalls", { count })}`}</span>
        </span>
        <span aria-hidden className="shrink-0 opacity-60">
          {expanded ? "▾" : "▸"}
        </span>
      </button>
      {/*
        Unmounted rather than hidden when closed. A run can hold twenty calls, each with its own
        output, and a `hidden` subtree is still twenty calls' worth of DOM — which is the cost
        `WindowedMessages` exists to bound. It is also what keeps a closed run out of the
        accessibility tree without an `aria-hidden` that would have to be kept in step.
      */}
      {expanded ? <div id={bodyId}>{children}</div> : null}
    </div>
  );
}
