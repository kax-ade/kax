import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Marks the transcript's scroll box, so anything inside it can find the box without knowing the
 * tree between.
 *
 * Lives here rather than in `Transcript.tsx` only so that this module can be imported by the rows
 * that live *inside* the viewport (`Round`, `ToolRun`, `TranscriptToolCall`) without an import cycle
 * back through the component that renders it.
 */
export const VIEWPORT_ATTR = "data-transcript-viewport";

/**
 * Open a disclosure without moving the row the reader just clicked.
 *
 * # The defect
 *
 * Expanding a folded round, or a run of tool calls, inserted several screens of content **below** a
 * row that was near the bottom of the pane — and the row jumped upward, often clean off the top. So
 * the reader pressed a control and lost sight of both it and the thing it revealed, which is the one
 * outcome a disclosure must not have: the first line of what opened should appear where the row
 * already was.
 *
 * Two mechanisms push it. The obvious one is that a transcript is read bottom-up, so a viewport
 * pinned to the end stays pinned as the content grows and everything above slides out of view. The
 * less obvious one is assistant-ui's own stick-to-bottom, which re-pins from a `MutationObserver` —
 * and therefore **after** React has committed, which is why fixing this in a layout effect alone is
 * not enough. See the two-stage restore below.
 *
 * # What it does
 *
 * Measures the row's top edge against the viewport's before the toggle, and puts it back at that
 * same offset afterwards. An offset rather than a height difference, for the reason
 * `scroll-anchor.ts` gives about the window's own restore: "how much taller did the document get" is
 * a different question from "how far did the reader's row move", and they come apart the moment
 * anything else on screen reflows.
 *
 * # Why it is not the scroll-anchoring the browser already has
 *
 * The viewport sets `[overflow-anchor:none]`, and it has to: Chromium's anchoring fought the
 * windowing badly enough to leave the view 273,000px from the end (see `TranscriptThread`). This is
 * the narrow, opt-in version of the same idea — one row, one interaction, nothing running while the
 * reader is not pressing anything.
 */
export interface AnchoredToggle<T extends HTMLElement> {
  /** Put this on the row whose position must not change — the header, not the body it reveals. */
  ref: RefObject<T>;
  /** Run the state change that opens or closes the body, holding {@link ref} where it is. */
  hold: (act: () => void) => void;
}

export function useAnchoredToggle<T extends HTMLElement>(): AnchoredToggle<T> {
  const ref = useRef<T>(null);
  /** The offset to restore to, set by `hold` and consumed by the effect below. */
  const want = useRef<number | undefined>(undefined);

  const hold = useCallback((act: () => void) => {
    const offset = offsetInViewport(ref.current);
    // `undefined` when the row is not inside a transcript viewport at all — a unit test rendering the
    // component bare, an archive view mid-mount. Nothing to hold it against, so the toggle is simply
    // itself, which is what this did before and is still correct.
    want.current = offset;
    act();
  }, []);

  /*
    **Deliberately no dependency array, and deliberately a short window rather than one correction.**

    No array, because the render that has to be corrected is whichever one the toggle produced, and
    this hook does not hold the state that changed — the caller does. The guard is `want.current`, so
    every other render costs one ref read.

    A window, because a single pass loses. assistant-ui's viewport re-pins to the end from a
    `MutationObserver`, which fires *after* the commit and after the next frame — so correcting once
    in the layout effect put the row back and then watched the library drag it to the bottom again,
    which looks exactly like the bug this fixes. Measured at the end of a scrollback: one pass left
    25px of drift, which is the whole of what the expansion revealed.

    So it holds the row for {@link HOLD_FRAMES} and stops as soon as two consecutive frames need no
    correction — which on the common path (nothing else fighting for the scroll offset) is the second
    frame. See {@link restore} for the escape hatch that keeps this from fighting the reader.
  */
  useLayoutEffect(() => {
    const target = want.current;
    if (target === undefined) return undefined;
    let frame = 0;
    let settled = 0;
    let handle = 0;
    const step = () => {
      const moved = restore(ref.current, target);
      settled = moved ? 0 : settled + 1;
      frame += 1;
      if (settled >= 2 || frame >= HOLD_FRAMES || moved === undefined) {
        want.current = undefined;
        return;
      }
      handle = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(handle);
  });

  return { ref, hold };
}

/** The scroll box this row is in, or `null` for a row rendered outside one. */
function viewportOf(row: HTMLElement | null): HTMLElement | null {
  return row?.closest<HTMLElement>(`[${VIEWPORT_ATTR}]`) ?? null;
}

/** How far below the viewport's top edge this row sits, in pixels. */
function offsetInViewport(row: HTMLElement | null): number | undefined {
  const viewport = viewportOf(row);
  if (row === null || viewport === null) return undefined;
  return row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
}

/**
 * How long to hold the row, in frames.
 *
 * Long enough to outlast the library's post-commit re-pin (one `MutationObserver` callback plus a
 * frame, measured at two to three), short enough that the whole window is under a fifth of a second —
 * so a reader who starts scrolling immediately after clicking meets it for a few frames at most, and
 * {@link restore}'s runaway guard covers even that.
 */
const HOLD_FRAMES = 10;

/**
 * Put the row back where it was, and report whether that took any moving.
 *
 * Returns `undefined` when there is nothing to measure against — the row has left the document, or
 * was never inside a viewport — which the caller reads as "stop trying".
 *
 * The `!== 0` guard is not micro-optimisation: writing `scrollTop` is what tells the viewport's own
 * scroll listener that the reader has moved, and doing it for a drift of zero would report a scroll
 * that did not happen on every toggle of every already-stable row.
 *
 * **The runaway guard is what keeps this from fighting the reader.** A drift wider than the viewport
 * is not the growth this compensates for — it is somebody having scrolled, or a rail jump, in the
 * fraction of a second the hold is open. Yanking them back to a row they have deliberately left is a
 * worse defect than the one being fixed, so the hold gives up instead.
 */
function restore(row: HTMLElement | null, target: number): boolean | undefined {
  const viewport = viewportOf(row);
  const now = offsetInViewport(row);
  if (viewport === null || now === undefined) return undefined;
  const drift = now - target;
  if (Math.abs(drift) > viewport.clientHeight) return undefined;
  if (drift === 0) return false;
  viewport.scrollTop += drift;
  return true;
}
