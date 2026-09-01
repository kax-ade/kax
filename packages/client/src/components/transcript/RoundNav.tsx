import { useEffect, useMemo, useState } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import type { Round, RoundStub } from "./rounds.js";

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
 * A **headless** round has no dot: there is no prompt to navigate to. See `Round.collapsible`.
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
  mounted,
  runningKey,
  frameRef,
  onReveal,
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
  /**
   * The rounds that are on screen right now, richer than the stubs above.
   *
   * Joined on the key so a mounted round's dot can still show a failed tool call in it, which a stub
   * cannot know without the linear scan `indexRounds` exists to avoid. A round outside the window
   * falls back to its own reported outcome, which is available for all of them.
   */
  mounted: readonly Round[];
  /** The round that is live, so its dot can pulse. `undefined` when nothing is running. */
  runningKey: string | undefined;
  /**
   * The element holding this rail *and* the scroll box, from which the scroll box is resolved.
   *
   * Not a ref on the viewport: that is `ThreadPrimitive.Viewport`, the library's own element, and
   * whether it forwards a ref is not a contract worth depending on. `VIEWPORT_ATTR` already exists
   * for this lookup and is what the window's own effects climb to.
   */
  frameRef: React.RefObject<HTMLElement>;
  /**
   * Mount back far enough that a round above the window is in the document.
   *
   * The rail scrolls to `[data-round=…]`, and for a round the window is holding back there is no such
   * element — so without this a dot for an older round was a button that did nothing. See
   * `TranscriptWindow.reveal`.
   */
  onReveal: (index: number) => void;
}) {
  const tr = useT();
  const current = useRoundInView(frameRef, rounds);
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
  /** By key, so a mounted round's dot keeps the tool-level `failed` a stub cannot see. */
  const live = useMemo(() => new Map(mounted.map((round) => [round.key, round])), [mounted]);

  // Nothing to index. A rail holding one dot is chrome pretending to be a control.
  if (rounds.length < 2) return null;

  return (
    <nav
      aria-label={tr("session.round.navAria")}
      data-round-nav
      /*
        `justify-center`, so a handful of dots reads as a deliberate control in the gutter rather than
        as a stray cluster pinned under the title bar — which is what `justify-start` looked like with
        three rounds in a tall pane. With enough rounds to fill the column it stops mattering and
        `overflow-y-auto` takes over.

        Not aligned with each round's *vertical position*, which is the obvious next step and is
        deliberately out of scope here: it needs a measure-and-reflow loop against a scroll box whose
        content changes size constantly, and the rail is useful without it.
      */
      className="scrollbar-none flex w-7 shrink-0 flex-col items-center justify-center gap-1.5 overflow-y-auto py-3"
    >
      {rounds.map((round) => {
        const running = round.key === runningKey;
        const active = round.key === current;
        /*
          Red when the round *ended* badly, and — only for a round we can see — when a tool call in it
          errored. The second half is the old rule and is kept for transcripts that carry no lifecycle
          edge **at all**, where it is the only signal there is. An `unknown` outcome is a reported
          end this build has no word for and takes the reported branch, not the fallback. See
          `roundBroke` in `Round.tsx`, which is the same decision for the header.
        */
        const failed = round.outcome === undefined
          ? live.get(round.key)?.failed === true
          : round.outcome === "failed";
        const name = round.prompt.length > 0
          ? tr("session.round.jumpTo", { prompt: round.prompt })
          : tr("session.round.jumpToUntitled");
        return (
          <button
            key={round.key}
            type="button"
            data-round-dot={round.key}
            {...(active ? { "data-round-dot-active": "" } : {})}
            // `title` as well as the accessible name: the name is what a screen reader announces,
            // the title is what a sighted reader gets on hover, and the two carry the same words on
            // purpose.
            title={name}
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
                return;
              }
              // Above the window, so there is nothing to scroll to yet. Mount back to it and let the
              // effect above finish the jump on the commit that puts it in the document.
              onReveal(round.index);
              setPending(round.key);
            }}
            /*
              The hit area is the button; the dot is drawn inside it. A 6px target is unusable with a
              trackpad and unreachable with a finger, so the button is the full 28px of the rail and
              the visible mark is the span.
            */
            className="flex h-4 w-full items-center justify-center"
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
              )}
            />
          </button>
        );
      })}
    </nav>
  );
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
    // `start`, so the round's prompt lands at the top of the pane rather than just inside it.
    // Guarded because jsdom does not implement it, and a rail click must not throw in a unit test.
    if (typeof element.scrollIntoView === "function") {
      element.scrollIntoView({ block: "start", behavior: "smooth" });
    }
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
function useRoundInView(frameRef: React.RefObject<HTMLElement>, rounds: readonly RoundStub[]): string | undefined {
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
    for (const element of viewport.querySelectorAll("[data-round]")) observer.observe(element);
    return () => observer.disconnect();
  }, [frameRef, keys]);

  return current;
}
