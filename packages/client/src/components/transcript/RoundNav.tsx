import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { TFunction } from "i18next";
import { useLocale, useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import type { RoundStub, RoundSummary } from "./rounds.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";
import { Tooltip } from "../ui/tooltip.js";
import { elapsedMs, formatElapsed } from "./elapsed.js";

/**
 * A column of dots down the left of the transcript, one per prompt.
 *
 * # Why it sits outside the scroll box
 *
 * It indexes the transcript, so it must not scroll with it. That also keeps it clear of two
 * invariants inside the viewport: `scroll-anchor.ts` picks its anchor by walking the viewport's
 * **direct children**, and `WindowedMessages`' `ResizeObserver` prunes by the same test — a rail
 * mounted in there would be a sibling of the messages and would be considered as an anchor.
 *
 * # What a dot says
 *
 * Three things beyond "click me": which round the reader is in (filled and larger — the scroll-spy
 * below), what state it is in (pulsing while it runs, `destructive` when something in it failed), and
 * which prompt it is (the button's accessible name and its tooltip).
 *
 * A reply loaded without its prompt also gets a dot, named as an untitled round.
 *
 * # Accessibility
 *
 * Real `<button>`s in a `<nav>`, each named by the prompt it jumps to — not a decorative strip with
 * an `aria-label`. And deliberately not the *only* route to a round: the transcript is linear text in
 * a `role="log"`, so a reader who cannot use this loses a shortcut rather than the content.
 */
/**
 * How long a rail jump waits for its round to mount before giving up.
 *
 * Generous against what it is waiting for — a `setState` in the provider plus the runtime's own
 * passive republish, which is a commit or two — and short against the life of a pane, which is what
 * the bound is for. See the effect that uses it.
 */
const REVEAL_TIMEOUT_MS = 2_000;

export function RoundNav({
  rounds,
  runningKey,
  sessionId,
  frameRef,
  onReveal,
  describe,
}: {
  /**
   * Every round in the **conversation** — see `indexRounds`.
   *
   * It used to be the rounds of whatever the runtime held, which is the *window*: on a long
   * transcript the rail showed a dozen dots for a conversation of two hundred rounds and said
   * nothing about the difference, so the one control whose job is to index the whole thing was
   * quietly indexing a slice of it.
   */
  rounds: readonly RoundStub[];
  /** The round that is live, so its dot can pulse. `undefined` when nothing is running. */
  runningKey: string | undefined;
  /**
   * Which conversation this rail indexes.
   *
   * Carried only so the {@link jumped} override can expire with the conversation it was made in: a
   * pane retargeted at another session must not keep a marker for a round that was never in it.
   */
  sessionId: string;
  /**
   * The element holding this rail *and* the scroll box, from which the scroll box is resolved.
   *
   * Not a ref on the viewport: that is `ThreadPrimitive.Viewport`, the library's own element, and
   * whether it forwards a ref is not a contract worth depending on. `VIEWPORT_ATTR` already exists
   * for this lookup and is what the window's own effects climb to.
   */
  frameRef: React.RefObject<HTMLElement | null>;
  /**
   * Mount back far enough that a round above the window is in the document.
   *
   * The rail scrolls to `[data-round=…]`, and for a round the window is holding back there is no such
   * element — so without this a dot for an older round was a button that did nothing. See
   * `TranscriptWindow.reveal`.
   */
  onReveal: (index: number) => void;
  /**
   * The round's question, final answer and time, for the panel a hovered dot shows. Read only while
   * that panel is open. Absent, a dot's panel shows its prompt alone.
   */
  describe?: (round: RoundStub) => RoundSummary | undefined;
}) {
  const tr = useT();
  const locale = useLocale();
  const spy = useRoundInView(frameRef, rounds);
  /**
   * The round the reader last **navigated to**, which outranks the spy until they scroll again.
   *
   * The spy answers "which round is on screen", and for the newest round those are different
   * questions — see {@link scrollToRound}: its top is placed as near the top of the pane as the
   * content allows, so a short last round sits in the spy's top band only by accident, and at the
   * end of the conversation the marker stays on some *earlier* round the reader has already left.
   * A rail whose dot did not light on the click it just received reads as a control that did
   * nothing, which is half of what this was reported as.
   *
   * Cleared on the reader's own scroll, and deliberately not on every `scroll` event: this rail
   * *causes* scrolls, so a blanket listener would cancel the override with the smooth scroll it is
   * standing in for. A wheel, a drag or a key is the reader taking the wheel back — the same
   * distinction `useAnchoredToggle` draws, and the same four events.
   */
  const [jumped, setJumped] = useState<{ session: string; key: string } | undefined>(undefined);
  /*
    **The listeners, bound to the scroll box and not re-bound per round.**

    On the frame rather than on `rounds`, so a streamed token does not unbind and rebind four
    listeners on every event.

    **Two commits, not one, and the second is not redundant.** `RoundNav` renders *beside* the frame
    in the same commit, so the ref is already populated when this effect runs — but the viewport is
    resolved by a query *inside* that subtree, and on the first render of a pane the assistant-ui
    viewport mounts in the same pass. A single attempt that found nothing would leave the rail
    without listeners for the life of the pane, and the only thing that would stop is the reader's
    scroll taking the marker back. Retried on the next commit, which costs one `querySelector` once.
  */
  const [bound, setBound] = useState(false);
  useEffect(() => {
    const viewport = viewportOf(frameRef.current);
    if (viewport === null) {
      // Re-run this effect next commit; guarded so a transcript with no viewport cannot loop.
      if (!bound) setBound(true);
      return undefined;
    }
    // `pointerdown`, not `click`: the reader has taken the wheel back the moment they press, and a
    // click that follows a drag starts with the same press.
    const release = () => setJumped((held) => (held === undefined ? held : undefined));
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const name of events) viewport.addEventListener(name, release, { passive: true });
    return () => {
      for (const name of events) viewport.removeEventListener(name, release);
    };
    // `bound` is read only to re-run the lookup once; it changes at most once per pane.
  }, [frameRef, bound]);
  /*
    Only while it still names a round that is on the rail. A jump to a round that has since left
    the conversation — the window retargeted under a live session, a `session.history` page
    arriving with a different head — would otherwise mark nothing, and the spy would be the better
    answer for every other round.
  */
  const current = (jumped !== undefined && jumped.session === sessionId && rounds.some((round) => round.key === jumped.key)
    ? jumped.key
    : undefined) ?? spy;
  /**
   * A jump whose target was not in the document yet, retried once it is.
   *
   * Mounting the window back is a `setState`, so the element the click wanted to scroll to arrives a
   * commit later. Held as state rather than chased with a timeout: the effect below re-runs on the
   * render that mounts it, which is exactly when there is something to scroll to.
   */
  const [pending, setPending] = useState<string | undefined>(undefined);
  /*
    **No dependency array, and the guard is the whole cost.**

    No array because the render that mounts the target is not one this component can name: it is
    produced by a `setState` in the *provider* above, and the runtime republishes its messages from a
    passive effect, so the arrival lands a commit or two later and is not visible in any prop here.
    With nothing pending this is one comparison per render.

    **The retry must not drive its own renders.** A version of this incremented an attempt counter in
    state when the target was absent — which re-renders, which runs the effect, which increments
    again: a synchronous burst that would have spent every attempt before the commit it was waiting
    for ever arrived. The give-up is a *clock* instead, below, so waiting costs nothing.
  */
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs after every commit by design, see above; it only ever clears `pending`
  useEffect(() => {
    if (pending === undefined) return;
    if (scrollToRound(viewportOf(frameRef.current), pending)) setPending(undefined);
  });
  /*
    Stop waiting for a round that is never going to mount.

    Without this a key that cannot resolve — a rail built from a conversation the pane has since been
    retargeted away from — leaves `pending` set for the life of the pane, and the effect above
    re-scans the viewport on every render for ever. A click that visibly did nothing is a better
    outcome than a pane that quietly gets slower. Raised by an independent review pass.
  */
  useEffect(() => {
    if (pending === undefined) return undefined;
    const timer = setTimeout(() => setPending(undefined), REVEAL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pending]);

  /*
    **The rail does not scroll; it slides** (owner, 2026-10-23). A long conversation's dots used to be
    a scroll box of their own, which meant two scroll positions to keep track of, and the marker could
    sit off screen while the transcript showed its round. Now the column is translated so the marked
    dot - or the one keyboard focus is on - sits in the middle of the rail, clamped so the first few
    dots stay at the top and the last few at the bottom rather than leaving an empty half-rail.
  */
  const railRef = useRef<HTMLElement | null>(null);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | undefined>(undefined);
  const [offset, setOffset] = useState(0);
  // Only while that dot is still on the rail: a round removed under keyboard focus emits no blur.
  const focusedDot = focusedKey !== undefined && rounds.some((round) => round.key === focusedKey) ? focusedKey : undefined;
  const centred = focusedDot ?? current;
  const dotKeys = rounds.map((round) => round.key).join(",");
  useLayoutEffect(() => {
    const rail = railRef.current;
    const column = columnRef.current;
    if (rail === null || column === null) return undefined;
    const measure = () => setOffset(railOffset(rail, column, centred));
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(rail);
    observer.observe(column);
    return () => observer.disconnect();
  }, [centred, dotKeys]);

  // Reserve the rail before history arrives so the transcript and composer never change width.
  if (rounds.length === 0) return <div aria-hidden data-round-nav-inline className="w-7 shrink-0" />;

  return (
    <nav
      ref={railRef}
      aria-label={tr("session.round.navAria")}
      data-round-nav
      data-round-nav-inline
      /*
        `justify-center`, so a handful of dots reads as a deliberate control in the gutter rather than
        as a stray cluster pinned under the title bar — which is what `justify-start` looked like with
        three rounds in a tall pane. With enough rounds to fill the column it stops mattering and
        `overflow-y-auto` takes over.

        Not aligned with each round's *vertical position*, which is the obvious next step and is
        deliberately out of scope here: it needs a measure-and-reflow loop against a scroll box whose
        content changes size constantly, and the rail is useful without it.
      */
      // `overflow-clip`, not `hidden`: a hidden box still scrolls when a dot inside it takes focus,
      // which would add a scroll offset on top of the slide below. A clipped one cannot scroll at all.
      className="flex w-7 shrink-0 flex-col overflow-clip"
      // Keyboard focus only: a click focuses the button too, and pinning the rail to it would stop the
      // rail following the transcript afterwards. A click's dot is marked by `jumped` instead.
      onFocus={(event) => {
        if (event.target.matches(":focus-visible")) setFocusedKey(event.target.getAttribute("data-round-dot") ?? undefined);
      }}
      /*
        The wheel over the rail scrolls the **transcript**: the rail has no scroll of its own, and as
        the reading position moves the marked dot does, and the rail slides to keep it centred. So
        every dot is reachable by pointer without the rail becoming a second scroll box.
      */
      onWheel={(event) => {
        // Ctrl+wheel (and a trackpad pinch, which arrives as one) is the browser's zoom, not a scroll.
        if (event.ctrlKey) return;
        const viewport = viewportOf(frameRef.current);
        if (viewport === null || typeof viewport.scrollBy !== "function") return;
        // The reader taking the wheel back, as the same gesture over the transcript is: neither a
        // pressed dot nor a focused one may hold the marker against it.
        setJumped(undefined);
        setFocusedKey(undefined);
        const unit = event.deltaMode === 1 ? WHEEL_LINE_PX : event.deltaMode === 2 ? viewport.clientHeight : 1;
        viewport.scrollBy({ top: event.deltaY * unit });
      }}
      onBlur={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocusedKey(undefined);
      }}
    >
      {/* Centred while it fits (`my-auto`); taller than the rail, it slides instead - see `railOffset`. */}
      <div
        ref={columnRef}
        data-round-nav-column
        className="relative my-auto flex shrink-0 flex-col items-center gap-1.5 py-3 transition-transform duration-200 motion-reduce:transition-none"
        style={offset === 0 ? undefined : { transform: `translateY(${-offset}px)` }}
      >
      {rounds.map((round) => {
        const running = round.key === runningKey;
        const active = round.key === current;
        /*
          Red when the round *ended* badly — and only then. This used to fall back to "a tool call in
          it errored" for a transcript with no lifecycle edge, as the header did; both stopped, for
          the same reason (`roundBroke` in `Round.tsx`): a step's failure is the step's verdict, said
          on the step's own row, and a red dot for a round that went on to finish was the rail
          crying wolf. An `unknown` outcome is a reported end this build has no word for, and is not
          red either.
        */
        const failed = round.outcome === "failed";
        const name = round.prompt.length > 0
          ? tr("session.round.jumpTo", { prompt: round.prompt })
          : tr("session.round.jumpToUntitled");
        return (
          /*
            A panel rather than the native `title` it replaced: the question alone said which round,
            and a reader hovering a dot wants to know what came of it without scrolling there - the
            final answer and when it happened, trimmed so a long reply cannot cover the transcript.
            Through `Tooltip` for its portal (the rail sits inside a clipping pane) and its hover and
            focus timing, so a sweep down the rail does not strobe a panel at every dot.
          */
          <Tooltip
            key={round.key}
            label={name}
            side="right"
            maxWidth={PANEL_MAX_WIDTH_PX}
            anchorClassName="w-full shrink-0"
            className="w-80 px-3 py-2 text-xs"
            render={() => (
              <RoundSummaryPanel
                summary={describe?.(round)}
                fallback={round.prompt}
                running={running}
                tr={tr}
                locale={locale}
              />
            )}
          >
          <button
            type="button"
            data-round-dot={round.key}
            {...(active ? { "data-round-dot-active": "" } : {})}
            aria-label={name}
            aria-current={active ? "true" : undefined}
            onClick={() => {
              if (scrollToRound(viewportOf(frameRef.current), round.key)) {
                /*
                  Cancel a jump still waiting for its round to mount.

                  Without this, "press an old dot, change your mind, press a mounted one" leaves the
                  first target pending — and when it does mount, the effect above scrolls there,
                  yanking the reader off the round they actually chose. A new navigation supersedes
                  the previous one. Raised by a second independent review pass.
                */
                setPending(undefined);
                setJumped({ session: sessionId, key: round.key });
                return;
              }
              // Above the window, so there is nothing to scroll to yet. Mount back to it and let the
              // effect above finish the jump on the commit that puts it in the document. The marker
              // follows here too, so the rail answers the click while the round is still arriving.
              setJumped({ session: sessionId, key: round.key });
              onReveal(round.index);
              setPending(round.key);
            }}
            /*
              The hit area is the button; the dot is drawn inside it. A 6px target is unusable with a
              trackpad and unreachable with a finger, so the button is the full 28px of the rail and
              the visible mark is the span.
            */
            className={`group flex h-4 w-full shrink-0 items-center justify-center rounded-sm ${FOCUS_RING_ROW}`}
          >
            <span
              aria-hidden
              className={cn(
                "rounded-full transition-all",
                active ? "h-2 w-2" : "h-1.5 w-1.5",
                running
                  ? "animate-pulse bg-muted-foreground motion-reduce:animate-none"
                  : failed
                    ? "bg-destructive"
                    : active
                      ? "bg-foreground/70"
                      : "bg-muted-foreground/40",
                // The dot under the pointer (or keyboard focus) says it is the one a click takes you to.
                failed
                  ? "group-hover:bg-destructive/70 group-focus-visible:bg-destructive/70"
                  : "group-hover:bg-foreground group-focus-visible:bg-foreground",
              )}
            />
          </button>
          </Tooltip>
        );
      })}
      </div>
    </nav>
  );
}

/**
 * How far to slide the dot column up so the dot `key` names sits in the middle of the rail.
 *
 * Clamped to `[0, overflow]`: a dot among the first few stays where it is, at the top, and one among
 * the last few lands at the bottom - centring those would leave the rail half empty. `0` while the
 * column fits. With no dot to centre (the spy has not answered yet), the newest end is shown, which is
 * where a transcript opens.
 */
export function railOffset(rail: HTMLElement, column: HTMLElement, key: string | undefined): number {
  const overflow = column.offsetHeight - rail.clientHeight;
  if (overflow <= 0) return 0;
  let dot: HTMLElement | undefined;
  if (key !== undefined) {
    for (const element of column.querySelectorAll<HTMLElement>("[data-round-dot]")) {
      if (element.getAttribute("data-round-dot") === key) { dot = element; break; }
    }
  }
  if (dot === undefined) return overflow;
  // `offsetTop` against the column, which is `relative` for exactly this read.
  const centre = dot.offsetTop + dot.offsetHeight / 2;
  return Math.min(Math.max(0, centre - rail.clientHeight / 2), overflow);
}

/** One wheel "line" in pixels, for a wheel that reports lines (`deltaMode` 1) rather than pixels. */
const WHEEL_LINE_PX = 16;

/** Wide enough for a few lines of an answer, narrow enough not to cover the transcript beside it. */
const PANEL_MAX_WIDTH_PX = 320;

/**
 * What a hovered dot says: when the round ran, what was asked, and what the agent finally answered.
 *
 * The texts arrive trimmed (`summaryText`), and are clamped again here by line, because a trimmed
 * paragraph still wraps further on a narrow window.
 */
function RoundSummaryPanel({
  summary,
  fallback,
  running,
  tr,
  locale,
}: {
  summary: RoundSummary | undefined;
  /** The prompt line the dot already carries, for a round nothing can describe. */
  fallback: string;
  running: boolean;
  tr: TFunction;
  locale: string;
}) {
  const prompt = summary?.prompt || fallback;
  const when = roundWhen(summary, tr, locale);
  return (
    <div data-round-summary className="flex min-w-0 flex-col gap-1.5">
      {when === undefined ? null : <p data-round-summary-when className="tabular-nums text-muted-foreground">{when}</p>}
      <div className="min-w-0">
        <p className="text-2xs font-medium text-muted-foreground">{tr("session.round.summaryQuestion")}</p>
        <p data-round-summary-question className="line-clamp-3 [overflow-wrap:anywhere]">
          {prompt.length > 0 ? prompt : tr("session.round.summaryUntitled")}
        </p>
      </div>
      <div className="min-w-0">
        <p className="text-2xs font-medium text-muted-foreground">{tr("session.round.summaryAnswer")}</p>
        {summary?.answer === undefined ? (
          <p data-round-summary-answer className="italic text-muted-foreground">
            {tr(running ? "session.round.summaryRunning" : "session.round.summaryNoAnswer")}
          </p>
        ) : (
          <p data-round-summary-answer className="line-clamp-5 [overflow-wrap:anywhere]">{summary.answer}</p>
        )}
      </div>
    </div>
  );
}

/**
 * "14:32 · 5m 34s", with the date in front when the round was not today. The clock is `Intl`'s, from
 * the UI's locale, for the reason `Round.tsx`'s `outcomeWord` gives.
 */
function roundWhen(summary: RoundSummary | undefined, tr: TFunction, locale: string): string | undefined {
  const at = summary?.startedAt === undefined ? Number.NaN : Date.parse(summary.startedAt);
  if (Number.isNaN(at)) return undefined;
  const started = new Date(at);
  const today = new Date().toDateString() === started.toDateString();
  const clock = new Intl.DateTimeFormat(locale, today
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(started);
  const span = elapsedMs(summary?.startedAt, summary?.endedAt);
  return span === undefined ? clock : `${clock} · ${formatElapsed(span, tr)}`;
}

/** The scroll box inside the frame. Kept in one place so the rail has one idea of where it is. */
function viewportOf(frame: HTMLElement | null): HTMLElement | null {
  return frame?.querySelector<HTMLElement>("[data-transcript-viewport]") ?? null;
}

/**
 * Scroll a round into view, reporting whether there was one to scroll to.
 *
 * The boolean is what tells a click apart from a click that has to wait: a round above the window
 * has no element, and silently doing nothing is how the rail used to answer for most of a long
 * conversation. See the caller.
 */
function scrollToRound(viewport: HTMLElement | null, key: string): boolean {
  if (viewport === null) return false;
  /*
    **Scanned and compared, not interpolated into a selector.**

    This built `[data-round="${CSS.escape(key)}"]`, and `CSS.escape` is not everywhere: it is absent
    from jsdom 24, so the first unit test to press a dot threw `Cannot read properties of undefined
    (reading 'escape')` from inside a click handler — which surfaces as "the round never mounted"
    rather than as a missing API. A round key is a message id off the wire, so it is also exactly the
    kind of value that should never be spliced into a selector in the first place.

    The scan is over the rounds that are mounted, which is at most one window's worth.
  */
  for (const element of viewport.querySelectorAll<HTMLElement>("[data-round]")) {
    if (element.getAttribute("data-round") !== key) continue;
    /*
      **This element's own scroll, and not `scrollIntoView`.** Two reasons, and each on its own is
      enough:

      - `scrollIntoView` scrolls **every** scrollable ancestor, not just this box. That is how a
        last-dot click came to move the app shell — see the `relative` on the viewport in
        `Transcript.tsx` for the whole mechanism. Containing the escapees removes that particular
        cause, but the cascade is a property of the API and would come back the moment anything
        above this box could scroll.
      - It has no idea where the end of the conversation is, and it says so in the wrong place for
        the one round where it matters. See below.

      Guarded because jsdom implements neither, and a rail click must not throw in a unit test.
    */
    if (typeof viewport.scrollTo !== "function") return true;
    /*
      **Where an anchor would put it: this round's top at the pane's top** — measured rather than
      read off `offsetTop`, which is relative to the nearest positioned ancestor and so silently
      changes meaning with the viewport's own `position`.
    */
    const top = element.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
    /*
      **Clamped to the end of the content.**

      The newest round is the one round whose top cannot reach the top of the pane: there is less
      than a pane's worth of conversation below it. There is also nothing *to* read below the last
      round, so the useful anchor there is the end of the conversation — it is the live end, and it
      is where the reader's attention already is.

      **The clamp is intent, not mechanism, and saying otherwise would overstate it.** Removing it
      changes nothing observable: a scroll offset past the end is clamped by the browser to
      `scrollHeight - clientHeight` regardless, which was measured by deleting this and re-running
      the spec (all four cases still green). It is written out because "go to the round's top" is the
      wrong *statement* for the last round — the next reader should not have to know that the
      platform silently corrects it — and because the scroll spy's answer depends on where the pane
      ends up rather than on what was asked for.

      Written as a clamp rather than as "is this the last round" for the same reason: content changes
      under the click (the window mounts a round a commit later, a live round grows between the press
      and the scroll), and `scrollHeight` is read at the moment of the scroll, so one expression holds
      for the newest round, for the frame in which it is not yet the newest, and for any other round
      with less than a pane below it.
    */
    const limit = viewport.scrollHeight - viewport.clientHeight;
    viewport.scrollTo({ top: Math.min(Math.max(0, top), limit), behavior: "smooth" });
    return true;
  }
  return false;
}

/**
 * Which round the reader is looking at, as a round key.
 *
 * An `IntersectionObserver` rather than a scroll handler doing arithmetic, because the question is
 * exactly what one answers — which of these boxes is on screen — and because the viewport already has
 * a scroll listener whose two jobs `WindowedMessages` documents at length. Adding a third reader of
 * `scrollTop` there would couple the rail to the windowing.
 *
 * **The topmost intersecting round wins**, not the largest: the reader reads downwards, so the round
 * whose top edge is highest on screen is the one they are in the middle of. Picking by area would jump
 * the marker forwards as soon as the *next* round grew taller than the remainder of the current one.
 *
 * Re-observed when the round list changes, because the elements are keyed by round and a new round
 * mounts a new box. The observer is on the round wrappers, which are stable DOM objects for the life
 * of a round — `Unstable_MessageById` keys on ids the store holds still (see `scroll-anchor.ts`).
 */
function useRoundInView(frameRef: React.RefObject<HTMLElement | null>, rounds: readonly RoundStub[]): string | undefined {
  const [current, setCurrent] = useState<string | undefined>(undefined);
  // A primitive, so the effect below re-runs when the *set* of rounds changes and not on every
  // render that rebuilds the filtered array.
  const keys = rounds.map((round) => round.key).join(",");

  useEffect(() => {
    const viewport = viewportOf(frameRef.current);
    if (viewport === null || typeof IntersectionObserver === "undefined") return undefined;
    const visible = new Set<Element>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target);
          else visible.delete(entry.target);
        }
        /*
          Re-read from the DOM rather than from the entries, and ordered by document position: the
          callback receives only what *changed*, so the set is the state and the winner has to be
          chosen across all of it.
        */
        let topmost: { key: string; top: number } | undefined;
        for (const element of visible) {
          const key = element.getAttribute("data-round");
          if (key === null) continue;
          const top = element.getBoundingClientRect().top;
          if (topmost === undefined || top < topmost.top) topmost = { key, top };
        }
        setCurrent(topmost?.key);
      },
      {
        root: viewport,
        /*
          A band at the top of the viewport rather than the whole of it. Without this, a short round
          fully on screen and the tall one below it are both "intersecting", and the marker sits on
          whichever is topmost even when the reader has scrolled well into the second. Measured
          against the top edge, which is where reading happens.
        */
        rootMargin: "0px 0px -70% 0px",
      },
    );
    const watched = new Set<Element>();
    const retarget = () => {
      for (const element of viewport.querySelectorAll("[data-round]")) {
        if (!watched.has(element)) { watched.add(element); observer.observe(element); }
      }
      for (const element of watched) {
        if (!viewport.contains(element)) { observer.unobserve(element); watched.delete(element); visible.delete(element); }
      }
    };
    retarget();
    const rows = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(retarget);
    rows?.observe(viewport, { childList: true });
    return () => { rows?.disconnect(); observer.disconnect(); };
  }, [frameRef, keys]);

  return current;
}
