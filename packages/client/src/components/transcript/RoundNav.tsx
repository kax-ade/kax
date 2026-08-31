import { useEffect, useState } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import type { Round } from "./rounds.js";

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
export function RoundNav({
  rounds,
  runningKey,
  frameRef,
}: {
  rounds: readonly Round[];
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
}) {
  const tr = useT();
  const navigable = rounds.filter((round) => round.promptId !== undefined);
  const current = useRoundInView(frameRef, navigable);

  // Nothing to index. A rail holding one dot is chrome pretending to be a control.
  if (navigable.length < 2) return null;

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
      {navigable.map((round) => {
        const running = round.key === runningKey;
        const active = round.key === current;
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
            onClick={() => scrollToRound(viewportOf(frameRef.current), round.key)}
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
                  : round.failed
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

function scrollToRound(viewport: HTMLElement | null, key: string) {
  const target = viewport?.querySelector<HTMLElement>(`[data-round="${CSS.escape(key)}"]`);
  // `start`, so the round's prompt lands at the top of the pane rather than just inside it.
  target?.scrollIntoView({ block: "start", behavior: "smooth" });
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
function useRoundInView(frameRef: React.RefObject<HTMLElement>, rounds: readonly Round[]): string | undefined {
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
