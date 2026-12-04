import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";

/**
 * The controls on a row that a hover card must **not** open over.
 *
 * Both sidebar cards -- the session row's (`ChatList`) and the project heading's (`SessionGroup`) --
 * open when the pointer rests on their row, and both rows carry buttons: `+`, `...`, Pin, Archive.
 * Each of those buttons has its own tooltip, so a card opening while the pointer is on one put two
 * floating things over the same spot, the card covering the label that says what the button does.
 * The card is about the *row*; a pointer on a button is about the button.
 *
 * So a row's buttons are marked with {@link CARD_EXEMPT}, and the row's `pointerover` asks
 * {@link onCardExemptControl}: on a marked control the card closes and its pending open is
 * cancelled, anywhere else on the row it opens as before. `pointerover` rather than `pointerenter`
 * because it fires again as the pointer moves *between* the row's children, which `pointerenter`
 * on the row does not -- moving from the title onto the `+` never leaves the row.
 *
 * Keyboard focus is not affected: tabbing onto a row still opens its card, because a keyboard user
 * has no other way to reach it and there is no pointer for it to sit under.
 */
export const CARD_EXEMPT = { "data-card-exempt": "" } as const;

/** Whether `target` is, or is inside, a control marked {@link CARD_EXEMPT}. */
export function onCardExemptControl(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-card-exempt]") !== null;
}

/**
 * **One card at a time**, across every title in the sidebar.
 *
 * The cards open the moment the pointer arrives, and close after a short grace on leave so the
 * pointer can cross the gap into one. Together those meant running from one title to the next left
 * the first card up beside the second for the length of the grace. So whichever card opens takes
 * the slot, and the card that held it closes there and then.
 *
 * **Except on the way to the card.** A card opens beside the sidebar, level with its title, so the
 * pointer travelling to a button low in it crosses the rows underneath -- and each of those would
 * open its own card and take the slot from the one being reached for. So while the pointer is inside
 * the triangle between where it left the title and the card's near edge, another title does not
 * open: it waits, and opens if the pointer is still on it when the card it deferred to closes. That
 * is the "aim" rule nested menus use. Moving straight down the list leaves the triangle at once, so
 * the next row still opens without a wait.
 *
 * A layout effect, so the card being displaced is gone before the browser paints the one that
 * displaced it -- two cards are never on screen at once, not even for a frame.
 */
export interface SoleHoverCard {
  /** Whether a title under the pointer at `point` may open its card now. If not, it is opened later. */
  mayOpen: (point: Point) => boolean;
  /** The pointer left this title. Pass its last position inside the row if known. */
  pointerLeft: (point?: Point) => void;
  /**
   * The pointer is on the row but not on its title -- one of its `CARD_EXEMPT` controls. A deferred
   * open is dropped, or it would land over the control's own tooltip.
   */
  offTitle: () => void;
  /** The pointer reached this title's card: it has arrived, so nothing is on its way there any more. */
  pointerInCard: () => void;
  /** Whether the pointer is still crossing from this title toward its card. */
  aimingAtCard: (point: Point) => boolean;
}
interface Point { clientX: number; clientY: number }
export function useSoleHoverCard(
  open: boolean,
  close: () => void,
  card: RefObject<HTMLElement | null>,
  /** Called when a deferred open comes due: the card this title waited on has closed. */
  openDeferred: () => void,
): SoleHoverCard {
  const closeRef = useRef(close);
  const openDeferredRef = useRef(openDeferred);
  useLayoutEffect(() => {
    closeRef.current = close;
    openDeferredRef.current = openDeferred;
  });
  const [sole] = useState(() => {
    const waiter = () => openDeferredRef.current();
    const shown: Shown = { close: () => closeRef.current(), card: () => card.current };
    return {
      shown,
      waiter,
      mayOpen: (point: Point) => {
        if (shownCard === shown) shown.from = undefined;
        if (shownCard === undefined || shownCard === shown || !aimingAt(shownCard, point)) return true;
        // Already waiting: a move between the title's children is not a new deferral.
        if (waiting !== waiter) wait(waiter);
        return false;
      },
      pointerLeft: (point?: Point) => {
        if (waiting === waiter) wait(undefined);
        if (shownCard === shown) shown.from = point && { x: point.clientX, y: point.clientY };
      },
      offTitle: () => {
        if (waiting === waiter) wait(undefined);
      },
      pointerInCard: () => {
        shown.from = undefined;
      },
      aimingAtCard: (point: Point) => aimingAt(shown, point),
    };
  });
  useLayoutEffect(() => {
    if (!open) return;
    const me = sole.shown;
    me.from = undefined;
    if (waiting === sole.waiter) wait(undefined);
    shownCard?.close();
    shownCard = me;
    return () => {
      if (shownCard !== me) return;
      shownCard = undefined;
      const next = waiting;
      wait(undefined);
      next?.();
    };
  }, [open, sole]);
  // A title unmounted while waiting must not be opened later. A layout cleanup, like the one that
  // runs the waiter, so a card and its waiter removed together do not open on the way out.
  useLayoutEffect(() => () => { if (waiting === sole.waiter) wait(undefined); }, [sole]);
  return sole;
}
interface Shown {
  close: () => void;
  card: () => HTMLElement | null;
  /** Where the pointer left this card's title, while it is on its way somewhere. */
  from?: { x: number; y: number };
}
let shownCard: Shown | undefined;
/** The title that deferred to `shownCard`, opened when that card closes. */
let waiting: (() => void) | undefined;
let waitTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * How long a title defers to a card being aimed at. The card normally settles it sooner -- its own
 * grace closes it, or the pointer arrives in it -- but one held open by keyboard focus does neither.
 */
const AIM_PATIENCE_MS = 300;
function wait(next: (() => void) | undefined): void {
  clearTimeout(waitTimer);
  waiting = next;
  if (next === undefined) return;
  waitTimer = setTimeout(() => {
    if (waiting !== next) return;
    waiting = undefined;
    next();
  }, AIM_PATIENCE_MS);
}

/** Whether `point` is inside the triangle from where the pointer left `shown`'s title to its card's near edge. */
function aimingAt(shown: Shown, point: Point): boolean {
  const from = shown.from;
  const rect = shown.card()?.getBoundingClientRect();
  if (from === undefined || rect === undefined || rect.width === 0) return false;
  const edge = rect.left >= from.x ? rect.left : rect.right;
  return inTriangle(
    { x: point.clientX, y: point.clientY },
    from,
    { x: edge, y: rect.top },
    { x: edge, y: rect.bottom },
  );
}
function inTriangle(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }): boolean {
  const side = (u: typeof p, v: typeof p, w: typeof p) => (v.x - u.x) * (w.y - u.y) - (v.y - u.y) * (w.x - u.x);
  const d1 = side(a, b, p);
  const d2 = side(b, c, p);
  const d3 = side(c, a, p);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

/**
 * How long a click on a title keeps its card shut while the pointer stays on the title.
 *
 * The click is the reader acting on the title -- opening the chat, folding the project -- and a card
 * sitting over the result of that is in the way of seeing it. So the card steps aside, and comes
 * back if the pointer is still resting there once this has passed.
 */
export const CARD_CLICK_PAUSE_MS = 1000;

/**
 * The pause a click puts on a title's card, and what ends it.
 *
 * - {@link CardClickPause.pause} on a primary-button press on the title: the caller closes its card,
 *   and opens are refused until the pause ends.
 * - When {@link CARD_CLICK_PAUSE_MS} has passed with the pointer still on the title, `reopen` runs.
 * - **Leaving ends the pause at once.** A pointer that leaves and comes back inside the second gets
 *   its card straight away, as on any other arrival -- the pause is about the click, not a cooldown.
 *
 * Whether the pointer is on the title is the caller's to say through {@link CardClickPause.pointer},
 * because only the caller knows which parts of its row are the title and which are exempt controls.
 */
export interface CardClickPause {
  pause: () => void;
  pointer: (onTitle: boolean) => void;
  paused: () => boolean;
}
export function useCardClickPause(reopen: () => void): CardClickPause {
  const reopenRef = useRef(reopen);
  useLayoutEffect(() => { reopenRef.current = reopen; });
  const [pause] = useState(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pausedNow = false;
    let onTitle = false;
    const end = () => {
      clearTimeout(timer);
      pausedNow = false;
    };
    return {
      end,
      pause: () => {
        clearTimeout(timer);
        pausedNow = true;
        timer = setTimeout(() => {
          pausedNow = false;
          if (onTitle) reopenRef.current();
        }, CARD_CLICK_PAUSE_MS);
      },
      pointer: (next: boolean) => {
        onTitle = next;
        if (!next) end();
      },
      paused: () => pausedNow,
    };
  });
  // A row unmounted mid-pause must not reopen a card belonging to nothing.
  useEffect(() => pause.end, [pause]);
  return pause;
}
