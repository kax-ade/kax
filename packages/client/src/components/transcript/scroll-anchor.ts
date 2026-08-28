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
 * exactly as it did before this existed. The one reachable case is a transcript with no messages
 * yet, where the fallback is also the right answer: there is no content to keep in place, and
 * preserving distance from the bottom leaves the reader at the end of what arrives.
 *
 * **The candidate may be the activity row rather than a message, and that is allowed.** Only when
 * every message is above the fold - a reader standing past the end of the conversation - and it is a
 * correct anchor while it exists, since it too sits below the insertion point and its own height
 * cannot move its own top edge. If it unmounts, the drift is `undefined` and the caller falls back;
 * that reader is at the end, where assistant-ui re-pins on the same mutation anyway.
 *
 * **The walk is linear in the messages above the reader, and it is cheap enough to leave linear.**
 * Measured in Chromium on the `archive-windowed-scrollback` fixture with the reader at the end: 46
 * siblings visited in 0.024 ms, about half a microsecond each. It costs no extra layout flush on the
 * hot path either - `WindowedMessages`' scroll handler reads `scrollHeight` on its first line, so
 * layout is already clean by the time the first rect is read. A binary search would be O(log n) and
 * is deliberately not used: it would be correct only while every child is in normal flow, which is
 * an invariant nothing here tests, and trading a silent wrong answer for a millisecond on a
 * transient is the wrong way round.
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
 * exists, and the caller's height arithmetic is the honest fallback. Measured against a real
 * prepend, that branch is not the ordinary path: every pre-existing message node survives one as the
 * same DOM object, because `Unstable_MessageById` is keyed on an id the archive's backwards
 * numbering (`ARCHIVE_SEQ_END`) and the live store's insert-only ordering both keep stable.
 *
 * **Parentage is the whole check, and a same-parent reorder past the marker is not guarded.** It
 * cannot happen: the marker is a sibling emitted *before* the message list in `TranscriptThread`'s
 * own children, so React has no reconciliation that moves a keyed message above it. Stated rather
 * than defended, because the cheap defence - remembering the marker and comparing document position
 * - would cost a second rect read per restore to enforce an invariant the render tree already has.
 */
export function contentAnchorDrift(viewport: HTMLElement, anchor: ContentAnchor | undefined): number | undefined {
  if (anchor === undefined || anchor.element.parentElement !== viewport) return undefined;
  return anchor.element.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset;
}
