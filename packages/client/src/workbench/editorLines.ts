/**
 * Turning an editor's vertical scroll position into a source line, and back.
 *
 * The design spec's first draft claimed a binary search over `getTopForLineNumber` yields an
 * *exact* line. It does not, and the claim was withdrawn; this module is the honest version. Three
 * things make the map from lines to pixels non-injective, and each gets a stated answer rather than
 * an accidental one:
 *
 * - **Folded lines share a top.** Every line inside a collapsed region reports the same pixel, so
 *   the sequence of tops has runs of duplicates and no inverse. A fold is resolved to the **first**
 *   line at that top and treated as a single anchor - which is what a reader means by "I am looking
 *   at that fold", and is stable under scrolling in either direction.
 * - **Wrapped lines are taller than one line-height, variably so.** Interpolation therefore runs
 *   across the whole wrapped block (`top(n)` to `top(n+1)`) rather than pretending each visual row
 *   is a line.
 * - **View zones and sticky scroll add pixels no source line owns.** Tops are queried with view
 *   zones included, so those pixels are attributed to the line they hang off. Inline widgets can
 *   still introduce small drift, and that is a limitation, not a bug being hidden.
 *
 * It remains better than the extension API's `character / (length + 2)` approximation, which is the
 * comparison that matters - but it is approximate, and callers should not build anything on it that
 * needs exactness.
 *
 * **Lines are 0-based and fractional at this module's boundary**, matching the preview's
 * `data-line`. `LineTops` speaks Monaco's 1-based lines; the conversion happens here and nowhere
 * else.
 */

/** The editor's vertical geometry, reduced to three questions. Monaco satisfies this directly. */
export interface LineTops {
  /** 1-based line count of the model. */
  lineCount(): number;
  /** Pixel top of a 1-based line, relative to the first line, view zones included. */
  topForLine(line: number): number;
  /** Total scrollable content height - the bottom of the last line. */
  contentHeight(): number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * The **smallest** 1-based line whose top is strictly greater than `pixel`, or `lineCount + 1`.
 *
 * A plain binary search over a non-decreasing sequence, which is what the tops are: the duplicates
 * a fold introduces do not break it, they only mean several lines share an answer.
 */
function firstLineBelow(tops: LineTops, pixel: number, count: number): number {
  let low = 1;
  let high = count + 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (tops.topForLine(middle) > pixel) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** The **smallest** 1-based line sharing `anchor`'s top - the head of a fold. */
function firstLineAtTop(tops: LineTops, anchor: number): number {
  const target = tops.topForLine(anchor);
  let low = 1;
  let high = anchor;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (tops.topForLine(middle) >= target) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * The (fractional, 0-based) source line at a given scroll position.
 *
 * Never negative, and never past the end of the last line: a scroll position above the first line
 * or below the bottom of the document is clamped rather than extrapolated. Extrapolating produces a
 * line the document does not have, which the other side then clamps *again* one conversion later -
 * and a discrepancy introduced by a clamp reads as drift rather than as the bug it is.
 */
export function lineAtScrollTop(tops: LineTops, scrollTop: number): number {
  const count = tops.lineCount();
  if (count <= 0) return 0;
  if (!Number.isFinite(scrollTop) || scrollTop <= tops.topForLine(1)) return 0;

  const below = firstLineBelow(tops, scrollTop, count);
  const anchor = Math.max(1, below - 1);
  const head = firstLineAtTop(tops, anchor);
  const anchorTop = tops.topForLine(anchor);
  const nextTop = below <= count ? tops.topForLine(below) : tops.contentHeight();
  const span = nextTop - anchorTop;
  // A fold or a wrapped block is one anchor of height `span`; the fraction is where inside it the
  // viewport starts. `span <= 0` is the degenerate case where the next line reports the same top,
  // which means there is nothing to interpolate across.
  const fraction = span > 0 ? clamp01((scrollTop - anchorTop) / span) : 0;
  return head - 1 + fraction;
}

/**
 * The scroll position that puts a (fractional, 0-based) source line at the top of the viewport.
 *
 * The inverse of {@link lineAtScrollTop} for every line that has a distinct top; for a line inside a
 * fold it returns the fold's own top, which is the only position that exists.
 */
export function scrollTopForLine(tops: LineTops, line: number): number {
  const count = tops.lineCount();
  if (count <= 0) return 0;
  if (!Number.isFinite(line) || line <= 0) return tops.topForLine(1);
  const oneBased = Math.min(count, Math.floor(line) + 1);
  const top = tops.topForLine(oneBased);
  const nextTop = oneBased < count ? tops.topForLine(oneBased + 1) : tops.contentHeight();
  const span = Math.max(0, nextTop - top);
  return top + span * clamp01(line - Math.floor(line));
}
