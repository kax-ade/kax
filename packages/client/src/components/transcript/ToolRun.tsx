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
 * # A run of one draws no header, but is still a run
 *
 * A disclosure wrapped round a single line adds a click and hides nothing, so `count === 1` renders as
 * a transparent wrapper: no header, no toggle, the call drawn bare.
 *
 * It is still *this component* rather than the call on its own, and that is the point. `planAgentRun`
 * used to emit a lone call as a plain part, so when a second call streamed in beside it the first
 * became a group member, changed **DOM parent**, and was unmounted and remounted — a call the reader
 * had opened snapped shut mid-stream. Keeping the wrapper from the first call keeps the ancestry
 * stable; only the header appears.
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
  /*
    A run of one draws no header, so there is nothing to fold and its body is always on screen.

    **Why the 1 → 2 transition cannot close the body under the reader**, which is the whole point of
    the wrapper existing at one call: a run only *grows* while its round is running, and a running
    round's default expansion is `running` — so `expanded` is already `true` by the time `grouped`
    flips and `open` stops being forced. A finished round never gains a call, and a reader cannot have
    stored a collapse for a singleton because a singleton has no control to collapse with. Stated
    rather than defended, because a second review pass read the expression as a remount hazard and the
    reasoning is not visible in it.
  */
  const grouped = count > 1;
  const open = !grouped || expanded;

  return (
    <div
      data-tool-run={toolCallId}
      // Borrows the tool block's geometry so a run sits exactly where the calls inside it would have:
      // `ml-2` under the agent's column, monospace, and the same measure. See `INDENTED_MEASURE`.
      className="ml-2 max-w-[calc(100%-2.5rem)] font-mono text-xs leading-relaxed"
    >
      {grouped ? (
        <button
          type="button"
          aria-expanded={expanded}
          /*
            **Only while the body exists.** It is unmounted when closed (see below), and
            `aria-controls` naming an id that is not in the document is a dangling reference — some
            screen readers announce a relationship the reader cannot follow, others drop the control's
            semantics entirely. `aria-expanded` alone is complete and correct for a closed disclosure.
            Introduced by the change that stopped rendering the body at all, and caught by a second
            review pass rather than by a test.
          */
          {...(open ? { "aria-controls": bodyId } : {})}
          onClick={toggle}
          className="flex w-full items-start gap-1.5 text-left hover:opacity-80"
        >
          {/* The dot is the run's status, drawn the way `TranscriptToolCall` draws a call's, and
              `aria-hidden` for the same reason: colour alone is the cue a reader who cannot see it
              does not get. Which is why `failed` is also carried **in words** below — a collapsed run
              that swallowed an error was otherwise indistinguishable from one that succeeded to
              anybody not seeing the red. Raised by an independent review pass. */}
          <span
            aria-hidden
            className={cn(
              "mt-[0.4em] h-1.5 w-1.5 shrink-0 rounded-full",
              failed ? "bg-destructive" : "bg-muted-foreground/60",
            )}
          />
          <span className="min-w-0 truncate text-foreground">
            {tr("session.round.toolRun", { tools: label })}
            <span className={cn(failed ? "text-destructive" : "text-muted-foreground")}>
              {` · ${tr("session.round.toolCalls", { count })}`}
              {failed ? ` · ${tr("session.round.someFailed")}` : ""}
            </span>
          </span>
          <span aria-hidden className="shrink-0 opacity-60">
            {expanded ? "▾" : "▸"}
          </span>
        </button>
      ) : null}
      {/*
        Unmounted rather than hidden when closed. A run can hold twenty calls, each with its own
        output, and a `hidden` subtree is still twenty calls' worth of DOM — which is the cost
        `WindowedMessages` exists to bound. It is also what keeps a closed run out of the
        accessibility tree without an `aria-hidden` that would have to be kept in step.

        The element itself is present in both states, so a call inside it keeps its ancestry — and its
        open/closed state — as the run grows past one. See the note at the top of this file.
      */}
      {open ? <div id={bodyId}>{children}</div> : null}
    </div>
  );
}
