import { useId, type ReactNode } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { toolRunSlot } from "../../store/roundMemory.js";
import { useRoundState } from "./Round.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";
import { useRoundExpansion } from "./useRoundExpansion.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";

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
 * # A run of one is a run, header and all
 *
 * `count === 1` used to render as a transparent wrapper — no header, no toggle, the call drawn bare —
 * on the argument that a disclosure round a single line adds a click and hides nothing.
 *
 * That produced two indents for one kind of row. A grouped run's header sat at this element's `ml-2`;
 * a lone call was the `TranscriptToolCall` itself, which adds its own `ml-2` inside — so its status
 * dot sat half a rem right of every other status dot in the transcript, for no reason a reader could
 * infer. The left edge of a column is a thing people read down, and a ragged one that encodes nothing
 * is worse than the click it saved.
 *
 * So every run draws its header and every call is nested under one. The wrapper was already
 * unconditional for a different reason that still holds: `planAgentRun` once emitted a lone call as a
 * plain part, so when a second call streamed in the first became a group member, changed **DOM
 * parent**, and was unmounted and remounted — a call the reader had opened snapped shut mid-stream.
 */
export function ToolRun({
  toolCallId,
  sessionId,
  tools,
  count,
  failed,
  openByDefault = false,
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
  /**
   * Start open regardless of the round's own default.
   *
   * True for the run that is a round's **last act** — see `Round.closingMessageId`. Such a run is
   * drawn even with the round folded, because it is the only thing a round that never answered has
   * to show, and drawing it collapsed would replace one row that says nothing with another.
   *
   * A *default*, not a lock: the reader's own toggle still overrides it and is still remembered.
   */
  openByDefault?: boolean;
  /** The individual calls, drawn only while the run is open. */
  children: ReactNode;
}) {
  const tr = useT();
  const { running } = useRoundState();
  /*
    **A run of one opens by default, and that is what keeps the uniform header free.**

    The header is here for the *margin* — every call at one indent, every status dot in one column —
    and not to hide anything. A single call has nothing worth hiding, which was the whole of the old
    argument for drawing no header at all; folding it as well would have answered the alignment
    complaint by charging a click for the row it aligned.

    So the structure is uniform and the *default* is what varies: a lone call is open, a burst is open
    only while its round runs. The reader can still fold it — the control is real — it simply does not
    start folded.
  */
  const { expanded, toggle } = useRoundExpansion(
    toolRunSlot(sessionId, toolCallId),
    running || count === 1 || openByDefault,
  );
  const bodyId = useId();
  // Twenty calls unfolding below this row used to shove it off the top of the pane. See
  // {@link useAnchoredToggle}; the header is what holds still, so the first call appears where the
  // header already was.
  const anchor = useAnchoredToggle<HTMLButtonElement>();

  const named = tools.slice(0, NAMED_TOOLS).join(", ");
  const label = tools.length > NAMED_TOOLS ? `${named}, ${tr("session.round.toolRunMore")}` : named;
  /*
    **Every run draws a header, including a run of one**, and that is a change from the version this
    file's opening note describes.

    The old rule — no header below two calls — was argued as "a disclosure wrapped round a single
    line adds a click and hides nothing", which is true in isolation and wrong in a column. It left
    two kinds of row at two different indents: a grouped run's header sat at the run's own `ml-2`,
    while a lone call was drawn bare and so sat at the *call's* `ml-2` inside it — half a rem further
    in, with its status dot in a different column from every other status dot on screen. A reader
    scanning the left edge for "what did it do next" was reading a ragged margin, and the raggedness
    encoded nothing: a burst of one and a burst of three are the same kind of thing.

    So the structure is now uniform — every tool call lives under a run header — and the alignment
    falls out of that rather than being maintained as a second rule. What it costs is the click the
    old argument was protecting, and that is the trade the uniform margin is worth.

    The wrapper was already unconditional, for a separate reason worth keeping in view: a lone call
    that became a group used to change **DOM parent**, so React unmounted and remounted it and a call
    the reader had opened snapped shut mid-stream. Nothing about that changes here.
  */
  const open = expanded;

  return (
    <div
      data-tool-run={toolCallId}
      // Borrows the tool block's geometry so a run sits exactly where the calls inside it would have:
      // `ml-2` under the agent's column, monospace, and the same measure. See `INDENTED_MEASURE`,
      // which is also where the `w-full` comes from — without it these rows were as narrow as their
      // own headline.
      className="ml-2 w-full max-w-[calc(100%-0.5rem)] font-mono text-xs leading-relaxed"
    >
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
          ref={anchor.ref}
          onClick={() => anchor.hold(toggle)}
          className={`flex w-full items-start gap-1.5 rounded-sm text-left hover:bg-accent/60 ${FOCUS_RING_ROW}`}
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
          {/* Only the tool names truncate. The failure words sit outside that span, so a narrow pane
              cuts the names first and never leaves the red dot as the only sign of a failure. */}
          <span className="min-w-0 truncate text-foreground">
            {tr("session.round.toolRun", { tools: label })}
            <span className={cn(failed ? "text-destructive" : "text-muted-foreground")}>
              {` · ${tr("session.round.toolCalls", { count })}`}
            </span>
          </span>
          {failed ? (
            <span className="shrink-0 text-destructive">{`· ${tr("session.round.someFailed")}`}</span>
          ) : null}
          <span aria-hidden className="shrink-0 opacity-60">
            {expanded ? "▾" : "▸"}
          </span>
      </button>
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
