import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";

import type { TFunction } from "i18next";
import { SessionProviderIcon } from "../ProviderIcon.js";
import { VENDOR_LABELS } from "../machine/sections.js";
import type { ResponseIdentity } from "./responseIdentity.js";

import { useLocale, useT, type MessageKey } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { roundSlot } from "../../store/roundMemory.js";
import { elapsedMs, formatElapsed } from "./elapsed.js";
import type { Round } from "./rounds.js";
import { TurnSummary } from "./TurnSummary.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";
import { useRoundExpansion } from "./useRoundExpansion.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";
import { RoundHistoryContext } from "./roundHistory.js";

/**
 * What a message inside a round needs to know about the round it is in.
 *
 * Deliberately small, and deliberately **not** the `Round` itself: an assistant message asks three
 * questions — am I folded, do I own the answer, and is the round still going — and handing it the
 * whole record would let it start deriving things the round has already decided.
 */
export interface RoundState {
  vendor?: ResponseIdentity["vendor"] | undefined;
  details?: ReactNode;
  /** Whether the round's intermediate work is on screen. */
  expanded: boolean;
  /** The round is still going, so its work is what the reader is here for. */
  running: boolean;
  /** The round has a lifecycle edge that establishes completion. */
  settled?: boolean;
  /**
   * The message holding the round's answer, or `undefined` when it ended on work.
   *
   * See `tailOwnerIndex`: an agent message compares its own id against this to learn whether its last
   * text part is the round's answer or just another paragraph of work.
   */
  tailMessageId: string | undefined;
  /**
   * The message whose **last slot** survives the fold, for a round that ended on work.
   *
   * See `Round.closingMessageId`. `undefined` when the round has an answer, which is already shown.
   */
  closingMessageId: string | undefined;
  /** The round's last message so far, so a tool group can tell it is the latest thing in the round. */
  lastMessageId?: string | undefined;
}

/** A message rendered outside any round — everything folded away, nothing to fold. */
const NO_ROUND: RoundState = {
  expanded: true,
  running: false,
  settled: true,
  tailMessageId: undefined,
  closingMessageId: undefined,
};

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
export const RoundBlock = memo(function RoundBlock({
  round: renderedRound,
  sessionId,
  running,
  settled,
  prompt,
  reply,
  identity,
}: {
  round: Round;
  /** Which conversation, so the reader's fold choice is remembered per round *and* per session. */
  sessionId: string;
  /**
   * This round is the live one. Decided by the caller from `sessionActivity`, and true for at most
   * the last round in a transcript — see `WindowedMessages`.
   */
  running: boolean;
  /**
   * `running === false` is a fact about this round, not an absence of news.
   *
   * False for at most the last round, and only when the transcript carries no lifecycle edge for a
   * session whose process is not known dead — a mirror of a human-driven conversation, whose newest
   * round may be in flight right now. See {@link effectiveOutcome} for what it gates.
   */
  settled: boolean;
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
  identity?: ResponseIdentity | undefined;
}) {
  const history = useContext(RoundHistoryContext);
  const summary = history?.summaries.get(renderedRound.key);
  const round = useMemo(() => (summary === undefined ? renderedRound : {
    ...renderedRound, key: summary.id, toolCalls: summary.toolCalls,
    startedAt: summary.startedAt, endedAt: summary.endedAt,
    durationMs: summary.durationMs ?? renderedRound.durationMs,
    outcome: summary.outcome ?? renderedRound.outcome,
    collapsible: true, hasIntermediate: true,
  }), [renderedRound, summary]);
  running = running && summary?.complete !== true;
  settled = settled || summary?.complete === true;
  const tr = useT();
  const locale = useLocale();
  const completion = running ? undefined : outcomeWord(tr, locale, round, running, settled);
  const details = useMemo(() => (
    <>
      <span>{tr("session.round.toolCalls", { count: round.toolCalls })}</span>
      {completion === undefined ? null : <><span aria-hidden>·</span><span data-round-outcome className={brokenOutcome(round, running, settled)}>{completion}</span></>}
    </>
  ), [tr, round, running, settled, completion]);
  const slot = roundSlot(sessionId, round.key);
  // Fold intermediate work by default even while running: only the latest text output stays visible
  // automatically, or — when no text output follows yet — the closing tool group survives the fold.
  const { expanded, toggle, reset } = useRoundExpansion(slot, false);
  const loaded = summary !== undefined && history?.loaded.has(summary.id);
  const summaryId = summary?.id;
  const expand = history?.expand;
  const loading = summaryId !== undefined && history?.loading.has(summaryId);
  const error = summaryId !== undefined && history?.errors.has(summaryId);
  const needsDetail = expanded || (running && round.tailMessageId === undefined);
  useEffect(() => {
    if (needsDetail && summaryId !== undefined && !loaded && !loading && !error) expand?.(summaryId);
  }, [needsDetail, summaryId, loaded, loading, error, expand]);
  useAutoCollapseOnEnd(running, reset);
  // The same rule the header's colour uses, so the test handle and the row agree about one word.
  const broken = roundBroke(round, running, settled);

  const lastMessageId = round.messageIds[round.messageIds.length - 1];
  const roundExpanded = round.collapsible ? expanded : true;
  const vendor = identity?.vendor;
  const roundContextValue = useMemo(() => ({
    // A headless round never folds, so its messages must not read a fold state at all.
    expanded: roundExpanded,
    running,
    settled,
    vendor,
    tailMessageId: round.tailMessageId,
    closingMessageId: round.closingMessageId,
    lastMessageId,
    details,
  }), [roundExpanded, running, settled, vendor, round.tailMessageId, round.closingMessageId, lastMessageId, details]);

  return (
    <div
      data-round={round.key}
      /*
        `bg-inherit` here as well as on the header, and it is not decoration: the header's fill is
        `inherit`, so this element is the link that hands it the pane's surface. See `RoundHeader`.
      */
      className="bg-inherit"
      {...(running ? { "data-round-running": "" } : {})}
      {...(broken ? { "data-round-failed": "" } : {})}
    >
      {round.collapsible && prompt != null ? <div data-round-prompt>{prompt}</div> : prompt}
      {round.collapsible ? (
        <RoundHeader
          sessionId={sessionId}
          round={round}
          running={running}
          settled={settled}
          expanded={expanded}
          onToggle={toggle}
          identity={identity}
        />
      ) : null}
      <RoundContext.Provider value={roundContextValue}>
        {summary?.truncated && !history?.loaded.has(round.key) ? <p className="py-1 text-xs text-muted-foreground">{tr("session.round.previewShortened")}</p> : null}
        {needsDetail && history?.cached !== true && summaryId !== undefined && !loaded && !error ? (
          <p role="status" className="flex items-center gap-1.5 py-2 text-xs text-muted-foreground">
            <LoaderCircle aria-hidden className="size-3.5 shrink-0 motion-safe:animate-spin" />
            {tr("session.round.loadingDetails")}
          </p>
        ) : null}
        {needsDetail && history?.errors.has(round.key) ? (
          <p role="alert" className="py-2 text-xs text-destructive">
            {history.errors.get(round.key)}{" "}
            <button type="button" className="underline" onClick={() => history.retry(round.key)}>{tr("session.round.retryDetails")}</button>
          </p>
        ) : null}
        {reply}
      </RoundContext.Provider>
      {/* After the reply and outside the fold: what the turn produced stays on screen when its work
          folds away. See `TurnSummary.tsx`. */}
      {round.agentMessageIds.length > 0 ? (
        <TurnSummary round={round} sessionId={sessionId} running={running} />
      ) : null}
    </div>
  );
});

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
/**
 * The row's own type and spacing, shared by the button and the plain-row branch.
 *
 * Codex treats elapsed time as quiet, regular-weight metadata and puts its divider on the next line.
 * That two-row silhouette matters more than making this look like an app section heading: the label
 * names the work above, while the full-width rule opens the final answer below.
 */
const HEADER_ROW = "block w-full px-1 text-xs font-normal text-muted-foreground";

/**
 * The catalog key for each of the three words, bare and with a clock time beside it.
 *
 * **No entry for `unknown`, deliberately**, which is why these are `Partial` records rather than
 * total ones: that outcome means the session reported an end this build has no word for, and the
 * honest rendering of it is no word at all. See {@link CadreRoundOutcome}.
 */
const OUTCOME_KEY = {
  done: "session.round.outcomeDone",
  cancelled: "session.round.outcomeCancelled",
  failed: "session.round.outcomeFailed",
} as const satisfies Partial<Record<NonNullable<Round["outcome"]>, MessageKey>>;

const OUTCOME_AT_KEY = {
  done: "session.round.outcomeDoneAt",
  cancelled: "session.round.outcomeCancelledAt",
  failed: "session.round.outcomeFailedAt",
} as const satisfies Partial<Record<NonNullable<Round["outcome"]>, MessageKey>>;

/**
 * The round's verdict, with the clock time it landed at when the transcript knows one.
 *
 * `done 14:32` rather than `done`, because the time is what makes the row a **place** in the session
 * rather than only a stopwatch reading: scrolling back through an afternoon, "how long did this
 * take" is the second question and "when was this" is the first.
 *
 * Through `Intl`, and given the UI's locale explicitly. A clock reading is not a translatable string
 * — no catalog can hold "2:31 PM" against "14:31" — and every `Intl` API silently falls back to the
 * *host* locale when handed `undefined`, which renders a Chinese UI's timestamps in English on an
 * English machine and passes every English test while doing it. `TimeDividerPart` documents the same
 * trap at more length.
 *
 * Falls back to the bare word when there is no usable stamp: an archive whose client wrote none, or
 * a span `spanOf` refused as half-written. A dangling "done " with a gap after it would be worse
 * than saying only what is known.
 */
function outcomeWord(
  tr: TFunction,
  locale: string,
  round: Round,
  running: boolean,
  settled: boolean,
): string | undefined {
  const outcome = effectiveOutcome(round, running, settled);
  /*
    **No word for a transcript with no lifecycle edge, and no "something failed" fallback.**

    This used to say `someFailed` there, on the argument that `Round.failed` was the only signal such
    a transcript had. It was the wrong signal: a step that errored is a fact about the step, not about
    the round — an agent that greps a path that is not there, notices, and finishes the job did not
    fail — and the tool-run row directly under this one already says "something failed" beside the
    step that did. Saying it twice, once about the wrong thing, is what made the row's loudest word
    a word readers learned to skip. So the row says how the round *ended* when the session reported
    that, and otherwise how long it took, and leaves the step's verdict to the step.
  */
  if (outcome === undefined) return undefined;
  // `unknown`: this build has no word for what the session reported, and printing the raw wire value
  // would put an untranslated string on the row. Nor may it borrow `someFailed` — the round ended,
  // and "some call in it errored" is not an answer to how. See `OUTCOME_KEY`.
  if (outcome === "unknown") return undefined;
  const at = round.endedAt === undefined ? Number.NaN : Date.parse(round.endedAt);
  if (Number.isNaN(at)) return tr(OUTCOME_KEY[outcome]);
  const time = outcomeTimeFormatter(locale).format(new Date(at));
  return tr(OUTCOME_AT_KEY[outcome], { time });
}

const outcomeFormatters = new Map<string, Intl.DateTimeFormat>();
function outcomeTimeFormatter(locale: string): Intl.DateTimeFormat {
  // Include current UTC offset so a long-running desktop window picks up system timezone changes.
  const key = `${locale}\u0000${new Date().getTimezoneOffset()}`;
  let formatter = outcomeFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
    outcomeFormatters.set(key, formatter);
    if (outcomeFormatters.size > 16) outcomeFormatters.delete(outcomeFormatters.keys().next().value!);
  }
  return formatter;
}

/**
 * Whether to draw this round in `destructive` — red dot, red words.
 *
 * The round's **own** verdict when it has one, which is the change: a red row used to mean "some
 * tool call in here errored", and that fired on most long rounds while saying nothing about whether
 * the round succeeded.
 *
 * **No fallback to {@link Round.failed}** for a transcript that carries no lifecycle edge — an
 * archive written before those were recorded, a mirror that never saw one. That fallback reddened the
 * row for a step's error and put "something failed" beside it, on a row that is about the round; the
 * step's own row says so already, in the same words, next to the thing that failed (see
 * {@link outcomeWord}). A round that *reported* `done` is never reddened by a failed step inside it,
 * and a round that reported nothing is not judged by one either.
 *
 * Never while it is still running: a live round has not ended, so it has not ended badly.
 */
function roundBroke(round: Round, running: boolean, settled: boolean): boolean {
  if (running) return false;
  return effectiveOutcome(round, running, settled) === "failed";
}

function brokenOutcome(round: Round, running: boolean, settled: boolean): string | undefined {
  return roundBroke(round, running, settled) ? "text-destructive" : undefined;
}

/**
 * The round's outcome, including the one this build can infer when the wire said nothing.
 *
 * **A finished round with no answer did not finish.** A round whose last act was work and which is
 * not running any more stopped in the middle of it — the turn was interrupted, the process went
 * away, the session ended — so `cancelled` is what happened to it. It used to render as a bare
 * duration, which reads exactly like a round that completed quietly and is the one state a reader
 * most needs told apart from that.
 *
 * **Only when "not running any more" is a fact, which is what `settled` says.** `running` is read
 * off the `state_update` stream, and a transcript with no such edge reads `false` there whatever
 * the agent is doing: a mirror of a human-driven session publishes none, by design. Its newest
 * round has no answer *because it is still being worked on*, and this inference called it
 * cancelled — a live Claude session read "cooked for 8m 6s, 9 tool uses, cancelled 19:09" with
 * its work folded away, mid-tool. An earlier round is settled whatever the stream says (the next
 * prompt closed it), so the caller clears the flag for at most the last one.
 *
 * Inferred here rather than in `rounds.ts`, and deliberately not written into
 * {@link CadreRoundSpan.outcome}: that field is *what the session reported*, and a renderer's
 * deduction has no business being stored beside it where an archive reader would take it for one.
 *
 * The wire always wins. A round that reported `end_turn` right after a tool call, with nothing to
 * say afterwards, is `done` and is not second-guessed here.
 */
function effectiveOutcome(round: Round, running: boolean, settled: boolean): Round["outcome"] {
  if (round.outcome !== undefined) return round.outcome;
  if (running || !settled) return undefined;
  return round.tailMessageId === undefined ? "cancelled" : undefined;
}

function RoundHeader({
  sessionId,
  round,
  running,
  settled,
  expanded,
  onToggle,
  identity,
}: {
  sessionId: string;
  round: Round;
  running: boolean;
  settled: boolean;
  expanded: boolean;
  onToggle: () => void;
  identity?: ResponseIdentity | undefined;
}) {
  const tr = useT();
  const duration = useRoundDuration(round, running);
  const broken = roundBroke(round, running, settled);
  /*
    Opening a round inserts its whole body below this row, and without this the row was pushed off
    the top of the pane by however much it revealed — the reader pressed a control and lost sight of
    both it and the work it uncovered. See {@link useAnchoredToggle}.

    Anchored on the *header*, not on the body: what has to hold still is the line that was clicked,
    so the first line of the work appears directly under where it already was.
  */
  const anchor = useAnchoredToggle<HTMLDivElement>();
  const summary = [
    duration === undefined
      ? undefined
      : running
        ? tr("session.round.runningFor", { duration })
        : tr("session.round.ranFor", { duration }),
  ].filter((piece): piece is string => piece !== undefined);
  // Failures and interruptions remain visible even while footer details are hidden.
  const verdict = effectiveOutcome(round, running, settled);
  const outcome = !running && (verdict === "failed" || verdict === "cancelled") ? tr(OUTCOME_KEY[verdict]) : undefined;

  const body = (
    <>
      {/* The status is carried in words as well as in the pulse and the colour, for the reason the
          tool block's dot is `aria-hidden` and followed by text: colour and motion are exactly the
          cues a reader who cannot see them does not get. "running for 12s" says the live case; the
          summary above says the failed one. */}
      {identity?.vendor ? <SessionProviderIcon sessionId={sessionId} vendor={identity.vendor} working={running} className={broken ? "text-destructive" : undefined} /> : broken ? (
        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" />
      ) : running ? (
        <span
          aria-hidden
          className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-muted-foreground motion-reduce:animate-none"
        />
      ) : null}
      <span className={cn("min-w-0 flex flex-wrap items-center gap-x-1.5", broken ? "text-destructive" : undefined)}>
        {[identity?.vendor ? VENDOR_LABELS[identity.vendor] : undefined, identity?.model, identity?.reasoningEffort, ...summary].filter((piece): piece is string => !!piece).map((piece, index) => <span key={`${index}:${piece}`} className="inline-flex min-w-0 items-center gap-1.5">{index > 0 ? <span aria-hidden>·</span> : null}<span className="[overflow-wrap:anywhere]">{piece}</span></span>)}
      </span>
      {outcome !== undefined ? (
        <span data-round-status className={cn("shrink-0", broken ? "text-destructive" : undefined)}>
          {identity?.vendor || identity?.model || identity?.reasoningEffort || summary.length > 0 ? <span aria-hidden className="mr-1.5">·</span> : null}{outcome}
        </span>
      ) : null}
      {round.hasIntermediate ? (
        <span aria-hidden className="shrink-0 opacity-60">
          {expanded ? "▾" : "▸"}
        </span>
      ) : null}
    </>
  );

  const label = <span data-round-label className="flex w-full items-center gap-1.5">{body}</span>;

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

      The viewport has no top padding, so `top-0` pins the band flush to its top. The prompt
      wrapper provides the normal-flow gap without adding space to the sticky band itself.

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
      ref={anchor.ref}
      /*
        **`bg-inherit`, not `bg-background`, and the difference is a whole surface.**

        This carried `bg-background/95` with a blur behind it, which is only the right colour in a
        pane that happens to paint `--background`. The transcript does not always: `parts.tsx`
        records that it renders onto `--card` in the buddy layout, and there the band came out a
        white slab on a grey pane — a strip of chrome the design never asked for, drawing the eye to
        the least interesting row on screen.

        `background-color: inherit` copies whatever the *parent element computed*, so a chain of them
        from the pane down carries the real surface here whatever it is. That is why the round
        wrapper, the viewport, the frame and `ThreadPrimitive.Root` all carry `bg-inherit` too: the
        chain is only as long as its first transparent link, and every one of those was transparent.
        Break the chain and the band goes see-through, which is visible immediately rather than
        subtly wrong.

        Fully opaque, so the blur is gone with the alpha: `backdrop-blur-sm` behind a solid fill is a
        composite nothing can see, on a row that repeats once per round.
      */
      className="sticky top-0 z-10 bg-inherit pb-2"
    >
      {round.hasIntermediate ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => anchor.hold(onToggle)}
          title={expanded ? tr("session.round.hideWork") : tr("session.round.showWork")}
          className={cn(HEADER_ROW, "text-left hover:text-foreground", FOCUS_RING_ROW)}
        >
          {label}
          <span className="sr-only">{expanded ? tr("session.round.hideWork") : tr("session.round.showWork")}</span>
        </button>
      ) : (
        <div className={HEADER_ROW}>{label}</div>
      )}
      {/* Codex-style section rule: below the label, outside the toggle hit area, and full-width. */}
      <span aria-hidden data-round-divider className="mx-1 mt-2 block border-t border-border/50" />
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
  const span = round.durationMs ?? elapsedMs(round.startedAt, round.endedAt);
  return span === undefined ? undefined : formatElapsed(span, tr);
}
