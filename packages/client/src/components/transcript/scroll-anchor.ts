/**
 * Keeping a reader's place across an insertion **above** them, by anchoring to a box rather than to
 * a height.
 *
 * Both scroll restores in the transcript stack - `WindowedMessages`' and `ArchivedSessionView`'s -
 * used to compute their correction as `viewport.scrollHeight - saved.scrollHeight`, a height
 * measured at capture against a height measured after the insertion landed. That difference answers
 * "how much taller did the document get", which is only the same question as "how far did the
 * reader's content move" when *nothing else* changed size in between. Something else routinely
 * does: a webfont settling re-wraps every bubble in the transcript at once, and the growth below the
 * reader is then added to a correction that should only have carried the growth above them.
 *
 * The fix is the standard one and it is not a better height: **record an element and where its top
 * edge sat inside the viewport, then put that same element back at that same offset.** The second
 * measurement is taken after everything has settled, and both measurements are of one object, so
 * every reflow anywhere in the document is either compensated (it was above the anchor, and it
 * really did move the reader) or ignored (it was below or inside the anchor, and it did not). There
 * is no capture-time height left to go stale, which is what makes this immune to a reflow that
 * lands in the *same frame* as the insertion - the case no re-measure can get in front of.
 *
 * **The anchor is chosen relative to the window marker, and that is the load-bearing part.** The
 * marker (`data-transcript-window`) is rendered immediately before the message list, so it *is* the
 * insertion point: everything after it in document order is content a prepend pushes down, and
 * everything before it - the marker itself, and the live transcript's seam bar - is content a
 * prepend does not move. An anchor taken from the wrong side of that line would measure a drift of
 * zero and restore nothing, which is precisely the failure this replaces, so "the first child that
 * is not the marker" is not an acceptable simplification of {@link captureContentAnchor}.
 */

/** A box in the scroll content, and where its top edge sat inside the viewport when it was taken. */
export interface ContentAnchor {
  element: Element;
  /** `element`'s top edge relative to the viewport's own, in CSS pixels. Negative above the fold. */
  offset: number;
}

/**
 * The topmost box the reader can actually see, or the last one when they are past all of them.
 *
 * Deliberately the *topmost visible* box rather than the head of the list. Anchoring to the head
 * would compensate the insertion and nothing else, leaving a reflow between the head and the reader
 * - which is exactly where a webfont's re-wrap lands, since it re-wraps the scrollback the reader
 * has already passed - to move them by its whole height. The topmost visible box has almost nothing
 * above it that the reader can see, so a reflow is either above it and compensated in full, or
 * below it and correctly ignored.
 *
 * `bottom > top` rather than `top >= top`: a box straddling the fold is the one the reader is
 * reading, and it is also the only candidate when the reader stands in the middle of a tall one.
 * Siblings in a column are ordered by their top edge, so the first match is the topmost.
 *
 * `undefined` when there is nothing to anchor to at all - no marker, a marker that is not a child
 * of this viewport, or a marker with no siblings after it. Every caller falls back to the height
 * arithmetic on `undefined` rather than skipping the restore, so an unanchored viewport behaves
 * exactly as it did before this existed.
 */
export function captureContentAnchor(viewport: HTMLElement, marker: Element | null | undefined): ContentAnchor | undefined {
  if (!marker || marker.parentElement !== viewport) return undefined;
  const top = viewport.getBoundingClientRect().top;
  let candidate: Element | undefined;
  for (let node = marker.nextElementSibling; node !== null; node = node.nextElementSibling) {
    candidate = node;
    if (node.getBoundingClientRect().bottom > top) break;
  }
  if (candidate === undefined) return undefined;
  return { element: candidate, offset: candidate.getBoundingClientRect().top - top };
}

/**
 * How far the anchored box has moved inside the viewport since it was captured - the number to add
 * to `scrollTop` to undo that move.
 *
 * `undefined` when the anchor cannot be honoured, which is one condition and not a heuristic: the
 * element is no longer a child of this viewport. That covers an unmounted node, a node the
 * transcript's own window dropped off the top, and a viewport that has been retargeted at another
 * conversation entirely - in all three the captured offset describes a layout that no longer
 * exists, and the caller's height arithmetic is the honest fallback.
 */
export function contentAnchorDrift(viewport: HTMLElement, anchor: ContentAnchor | undefined): number | undefined {
  if (anchor === undefined || anchor.element.parentElement !== viewport) return undefined;
  return anchor.element.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset;
}
