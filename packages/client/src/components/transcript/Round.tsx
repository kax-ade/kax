import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { roundSlot } from "../../store/roundMemory.js";
import { elapsedMs, formatElapsed } from "./elapsed.js";
import type { Round } from "./rounds.js";
import { useRoundExpansion } from "./useRoundExpansion.js";

/**
 * What a message inside a round needs to know about the round it is in.
 *
 * Deliberately small, and deliberately **not** the `Round` itself: an assistant message asks three
 * questions — am I folded, do I own the answer, and is the round still going — and handing it the
 * whole record would let it start deriving things the round has already decided.
 */
export interface RoundState {
  /** Whether the round's intermediate work is on screen. */
  expanded: boolean;
  /** The round is still going, so its work is what the reader is here for. */
  running: boolean;
  /**
   * The message holding the round's answer, or `undefined` when it ended on work.
   *
   * See `tailOwnerIndex`: an agent message compares its own id against this to learn whether its last
   * text part is the round's answer or just another paragraph of work.
   */
  tailMessageId: string | undefined;
}

/** A message rendered outside any round — everything folded away, nothing to fold. */
const NO_ROUND: RoundState = { expanded: true, running: false, tailMessageId: undefined };

const RoundContext = createContext<RoundState>(NO_ROUND);

export function useRoundState(): RoundState {
  return useContext(RoundContext);
}

/**
 * One round: its prompt, a sticky header saying how long it took, and the agent's reply.
 *
 * # The header is sticky, and that is the point of it being a header
 *
 * `position: sticky` inside the scroll box, so while a round is on screen its own header stays at the
 * top of the pane and the next round's pushes it out. A tall round — six tool calls and a long answer
 * — otherwise scrolls the only thing identifying it off the top, and the reader is left in the middle
 * of output with no way to tell which prompt produced it.
 *
 * Sticky works here for a structural reason worth stating, because it is easy to break: the round is
 * a **direct child of the scroll viewport**, so the header's containing block is the round and its
 * stickiness is naturally bounded by it. Nothing between here and the viewport may set
 * `overflow: hidden` — that silently turns sticky into static (see the `overflow-hidden` on the tool
 * block, which is why the header is not inside one).
 *
 * # Why the header exists even when there is nothing to fold
 *
 * A round with no tool calls still gets one. Two reasons: it says how long the round took, which is
 * information whether or not there is work to hide; and a header that appeared and vanished
 * round-by-round would make the sticky strip flicker as the reader scrolls, which is worse than a
 * quiet row that is always there. The *control* is what is conditional — see `hasIntermediate`.
 *
 * A **headless** round gets no header at all: there is no prompt, so there is nothing this is a round
 * of. See `Round.collapsible`.
 */
export function RoundBlock({
  round,
  sessionId,
  running,
  prompt,
  reply,
}: {
  round: Round;
  /** Which conversation, so the reader's fold choice is remembered per round *and* per session. */
  sessionId: string;
  /**
   * This round is the live one. Decided by the caller from `sessionActivity`, and true for at most
   * the last round in a transcript — see `WindowedMessages`.
   */
  running: boolean;
  /** The human turn that opened the round, or `null` for a headless one. */
  prompt: ReactNode;
  /**
   * The agent's messages.
   *
   * Two slots rather than one `children`, because the header goes **between** them: the work it
   * summarises happened after the prompt and before the answer, and a summary above the prompt would
   * describe a round the reader has not read the question for yet.
   */
  reply: ReactNode;
}) {
  const slot = roundSlot(sessionId, round.key);
  // The default the reader's choice overrides: watch the work while it happens, fold it once it is
  // over. This is requirement 5(a)/5(b), expressed as one boolean.
  const { expanded, toggle, reset } = useRoundExpansion(slot, running);
  useAutoCollapseOnEnd(running, reset);

  return (
    <div
      data-round={round.key}
      {...(running ? { "data-round-running": "" } : {})}
      {...(round.failed ? { "data-round-failed": "" } : {})}
    >
      {prompt}
      {round.collapsible ? (
        <RoundHeader round={round} running={running} expanded={expanded} onToggle={toggle} />
      ) : null}
      <RoundContext.Provider
        value={{
          // A headless round never folds, so its messages must not read a fold state at all.
          expanded: round.collapsible ? expanded : true,
          running,
          tailMessageId: round.tailMessageId,
        }}
      >
        {reply}
      </RoundContext.Provider>
    </div>
  );
}

/**
 * Fold a round's work away the moment the round stops running, discarding the choice the reader made
 * while it was.
 *
 * Requirement 5(c): the expansion meant "let me watch this happen", and that is over. Dropping the
 * *override* rather than writing `collapsed` is what makes this prune the persisted document instead
 * of growing it.
 *
 * **Only on the transition, and the guard is the whole of it.** Seeded with the current value rather
 * than with `false`, so a round mounted already-finished — which is every round in a scrollback —
 * does not read as having just ended. Without that seed, opening a conversation would silently
 * discard every remembered "keep this one open" on the first commit.
 */
function useAutoCollapseOnEnd(running: boolean, reset: () => void) {
  const wasRunning = useRef(running);
  useEffect(() => {
    const ended = wasRunning.current && !running;
    wasRunning.current = running;
    if (ended) reset();
  }, [running, reset]);
}

/**
 * The row that says how long the round took, and folds its work away.
 *
 * It is a `<button>` when there is work to fold and a plain row when there is not, rather than a
 * disabled button: an affordance that announces itself and then does nothing is worse than no
 * affordance. Same rule `TranscriptToolCall` follows for a call with no body.
 */
function RoundHeader({
  round,
  running,
  expanded,
  onToggle,
}: {
  round: Round;
  running: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const tr = useT();
  const duration = useRoundDuration(round, running);
  const summary = [
    duration === undefined
      ? undefined
      : running
        ? tr("session.round.runningFor", { duration })
        : tr("session.round.ranFor", { duration }),
    round.toolCalls > 0 ? tr("session.round.toolCalls", { count: round.toolCalls }) : undefined,
    /*
      **The failure has to be in words, and it was not.** The header carried a red dot and the text
      "ran for 7m 34s · 5 tool calls", so a folded round that swallowed an error was indistinguishable
      from one that succeeded unless you could see the colour — and folded is the state where the error
      is otherwise off screen entirely. Raised by an independent review pass.

      Visible rather than `sr-only`, which is where this departs from `TranscriptToolCall`'s status.
      That one has a *word for every state* and is noise on the common one; this appears only when
      something failed, and colour-blind readers are not served by a span they cannot see either.
    */
    round.failed ? tr("session.round.someFailed") : undefined,
  ].filter((piece): piece is string => piece !== undefined);

  const body = (
    <>
      {/* The status is carried in words as well as in the pulse and the colour, for the reason the
          tool block's dot is `aria-hidden` and followed by text: colour and motion are exactly the
          cues a reader who cannot see them does not get. "running for 12s" says the live case; the
          summary above says the failed one. */}
      {round.failed ? (
        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" />
      ) : running ? (
        <span
          aria-hidden
          className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-muted-foreground motion-reduce:animate-none"
        />
      ) : null}
      <span className={cn("truncate", round.failed ? "text-destructive" : undefined)}>
        {summary.join(" · ")}
      </span>
      {round.hasIntermediate ? (
        <span aria-hidden className="shrink-0 opacity-60">
          {expanded ? "▾" : "▸"}
        </span>
      ) : null}
    </>
  );

  return (
    /*
      Sticky, with a background: a transparent sticky row would have the transcript scrolling
      *through* its text.

      **No negative inline margin.** This carried `-mx-1` to bleed the fill past the message column so
      the strip read as a band rather than as a floating pill, and it cost 4px of horizontal overflow
      on **every** round — caught by `scenarios.spec.ts`'s "nothing runs off the side of its own box".
      The obvious repair, `overflow-x-hidden` on the round, is the one thing that must not happen
      here: `overflow: hidden` on an ancestor makes it the scroll container and turns `sticky` back
      into `static`, silently. So the band is the column's width, which is the width every other row
      in the transcript has anyway.

      **`-top-2`, not `top-0`, and the two rem it makes up for are the viewport's `py-2`.** `sticky`
      pins to the scroll container's *padding* box, so `top-0` parked the band 8px below the pane's
      top edge — and an 8px strip of the transcript then slid through the gap above it, which is a
      smaller version of the exact defect a sticky header is here to fix. Measured: the header landed
      at `viewport.y + 8` with the round scrolled into. The offset pulls it flush, and the `pt-2`
      below puts the 8px back *inside* the band so the text does not move.

      `z-10` puts it over the messages it covers and under the composer and every popover, which sit
      outside this scroll box entirely.
    */
    <div
      /*
        The handle both suites find this row by. A class name is not a contract — `sticky` is the
        thing under test and `-mx-1` is arbitrary — and the obvious fallback of "the round's first
        `button[aria-expanded]`" is *wrong*: with a store behind the transcript the speaker's name is
        wrapped in a `UserCard` trigger, which carries `aria-expanded` and comes first in the round.
        That cost a debugging round trip.
      */
      data-round-header
      className="sticky -top-2 z-10 mb-1 mt-3 bg-background/95 pt-2 backdrop-blur-sm"
    >
      {round.hasIntermediate ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          title={expanded ? tr("session.round.hideWork") : tr("session.round.showWork")}
          className="flex w-full items-center gap-1.5 px-1 py-1 text-left text-xs text-muted-foreground hover:text-foreground"
        >
          {body}
          <span className="sr-only">{expanded ? tr("session.round.hideWork") : tr("session.round.showWork")}</span>
        </button>
      ) : (
        <div className="flex w-full items-center gap-1.5 px-1 py-1 text-xs text-muted-foreground">{body}</div>
      )}
    </div>
  );
}

/**
 * How long the round has taken, as words — ticking while it runs, fixed once it has not.
 *
 * Two clocks, and the split matters. A **finished** round is a span between two stamps the transcript
 * carries, so it is computed once and never moves; re-deriving it from the wall clock would make a
 * conversation from last week claim to have taken a week. A **running** round has no end stamp yet,
 * so it counts from its start against the wall clock, on a one-second interval.
 *
 * The interval is set up only while running, so a scrollback of two hundred finished rounds installs
 * no timers at all. `TranscriptThread` notes that the activity line's per-second tick wakes the
 * viewport's `MutationObserver`; this adds at most one more ticking row, and only ever one, because
 * at most one round is running.
 */
function useRoundDuration(round: Round, running: boolean): string | undefined {
  const tr = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  if (running) {
    const started = round.startedAt === undefined ? undefined : Date.parse(round.startedAt);
    if (started === undefined || Number.isNaN(started)) return undefined;
    return formatElapsed(now - started, tr);
  }
  const span = elapsedMs(round.startedAt, round.endedAt);
  return span === undefined ? undefined : formatElapsed(span, tr);
}
