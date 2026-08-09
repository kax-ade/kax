/**
 * Bidirectional scroll sync between a markdown source editor and its rendered preview.
 *
 * This is a **port of VS Code's own preview script** (`markdown-language-features`,
 * `resources/index.js`), not a fresh design: bracketing-element lookup for editor -> preview,
 * interpolation inside a fence against its padding-adjusted box, and a binary search over *visible*
 * elements for preview -> editor. The arithmetic is theirs line for line. Three things are changed,
 * each for a stated reason:
 *
 * 1. **Geometry is container-relative.** Their preview is a whole document scrolled by the window,
 *    so they add `window.scrollY` to a viewport-relative `getBoundingClientRect().top`. Ours scrolls
 *    inside a pane, so the same quantity is `container.scrollTop + (rect.top - containerRect.top)`.
 *    Every `window.scrollY` in the original is a `scrollTop` here and every `rect.top` is measured
 *    from the container's own top. The correspondence is exact, which is what makes the port
 *    checkable against the original rather than merely inspired by it.
 * 2. **Nothing here scrolls anything.** The functions return offsets and line numbers; the caller
 *    applies them. That is what lets the interpolation be tested against fabricated geometry
 *    instead of only through a live pane.
 * 3. **`Math.max(1, target)` is dropped**, in favour of `Math.max(0, target)`. Theirs exists to keep
 *    a scroll event firing at the top of the document; it also makes exact top alignment impossible
 *    and biases every document by a pixel. The caller handles "the scroll produced no event"
 *    directly instead.
 *
 * ## Degenerate cases
 *
 * Every one of these has a defined answer here, because an undefined one is where `NaN` and
 * discontinuities come from - and a `NaN` fed to `scrollTop` is silently ignored by the browser,
 * which looks exactly like sync not being wired up at all.
 *
 * | Case | Answer |
 * |---|---|
 * | no mapped elements | `undefined` / `null` - the caller does nothing |
 * | one mapped element | interpolate within it by the line's fractional part |
 * | `next.line === previous.line` | fall back to the fractional-part rule |
 * | `next.top === previous.top` | zero-width interval; snap to `previous` |
 * | before the first block | offset 0 |
 * | after the last block | interpolate inside the last block; never extrapolate past it |
 */

import { CODE_LINE_CLASS } from "./lineMap.js";

/** One mapped block: the element that owns a source line, and the interior of a fence. */
export interface CodeLineEntry {
  /** The element whose box the line maps onto. For a fence this is the `<pre>`. */
  element: HTMLElement;
  /** 0-based source line. `-1` marks the synthetic entry that covers the space above the first block. */
  line: number;
  /** A fence's `<code>`, which is what makes this entry an interpolated range rather than a point. */
  codeElement?: HTMLElement;
  /** 0-based source line of the fence's last line. Only ever set with `codeElement`. */
  endLine?: number;
  /** `<details>` ancestors, all of which must be open for this entry to be on screen. */
  collapsibleParents: HTMLElement[];
}

/**
 * Where the preview's scroll container is, so a viewport-relative rectangle can be turned into a
 * content-relative one.
 *
 * Captured once per conversion rather than read per element: `getBoundingClientRect` on the
 * container inside a loop over a hundred blocks is a hundred forced layouts.
 */
export interface PreviewGeometry {
  /** `container.scrollTop`. */
  scrollTop: number;
  /** `container.getBoundingClientRect().top`. */
  containerTop: number;
}

export function previewGeometry(container: HTMLElement): PreviewGeometry {
  return { scrollTop: container.scrollTop, containerTop: container.getBoundingClientRect().top };
}

interface Bounds {
  /** Relative to the container's own top edge, i.e. what `rect.top` is to the viewport. */
  top: number;
  height: number;
}

// ---------------------------------------------------------------------------
// Building the map
// ---------------------------------------------------------------------------

/**
 * The mapped elements inside `root`, in document order.
 *
 * `root` is the rendered document, and it doubles as the synthetic `line: -1` entry that covers
 * everything above the first block - which is what gives "scroll to line 0" and "what line is the
 * very top of the pane" defined answers. VS Code uses `document.body` for the same purpose.
 *
 * Three kinds of element are dropped, and the drops are here rather than in the stamping plugin on
 * purpose: this is the code whose correctness depends on them, so it is the code that should
 * enforce them.
 *
 * - **`UL` / `OL`** - list containers. Their box coincides with their first item's.
 * - **A `PRE` carrying `data-line`** - a fence is mapped through its `<code>`, and counting the
 *   `<pre>` as well would enter the same box twice.
 * - **Anything that breaks monotonicity.** GFM footnote definitions are rendered in *reference*
 *   order in a trailing section, so a document that defines `[^2]` before `[^1]` emits a decreasing
 *   line sequence - and a binary search over a non-monotone key answers arbitrarily rather than
 *   failing. Offenders are dropped and reported in development.
 */
export function collectCodeLines(root: HTMLElement): CodeLineEntry[] {
  const entries: CodeLineEntry[] = [
    { element: root, line: -1, collapsibleParents: collapsibleParents(root) },
  ];
  for (const element of root.getElementsByClassName(CODE_LINE_CLASS)) {
    if (!(element instanceof HTMLElement)) continue;
    const line = Number(element.getAttribute("data-line"));
    if (!Number.isFinite(line)) continue;
    const parent = element.parentElement;
    if (element.tagName === "CODE" && parent && parent.tagName === "PRE") {
      const endLine = Number(element.getAttribute("data-end-line"));
      entries.push({
        element: parent,
        line,
        codeElement: element,
        // A fence whose end is missing or not after its start is a point, not a range: the
        // interpolation below divides by `endLine - line`.
        ...(Number.isFinite(endLine) && endLine > line ? { endLine } : {}),
        collapsibleParents: collapsibleParents(parent),
      });
      continue;
    }
    if (element.tagName === "PRE" || element.tagName === "UL" || element.tagName === "OL") continue;
    entries.push({ element, line, collapsibleParents: collapsibleParents(element) });
  }
  return enforceMonotonic(entries);
}

function collapsibleParents(element: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (node.tagName === "DETAILS") found.push(node);
  }
  return found;
}

/**
 * Drop entries that would make the line sequence decrease, and say so in development.
 *
 * Dropping rather than throwing: a document with an out-of-order footnote is a document the reader
 * still wants to read, and a preview that scrolls to a slightly wrong place is better than one
 * whose binary search returns an arbitrary answer. The `console.error` is what stops the drop being
 * silent - it should be rare enough that a build which logs it every keystroke is a bug in the
 * stamping, not noise to be filtered.
 */
function enforceMonotonic(entries: CodeLineEntry[]): CodeLineEntry[] {
  const kept: CodeLineEntry[] = [];
  let dropped = 0;
  for (const entry of entries) {
    const previous = kept[kept.length - 1];
    if (previous && entry.line < previous.line) {
      dropped += 1;
      continue;
    }
    kept.push(entry);
  }
  if (dropped > 0) {
    console.error(
      `[cadre] markdown line map: dropped ${dropped} element(s) whose source line went backwards; ` +
        "scroll sync will skip them",
    );
  }
  return kept;
}

/**
 * Whether this entry is on screen at all.
 *
 * A collapsed `<details>`, `display: none`, `visibility: hidden` or a zero-sized box all mean the
 * element occupies no vertical space, and an entry with no height in the middle of the sequence
 * makes the binary search's "is the offset past this element" question unanswerable.
 */
export function isEntryVisible(entry: CodeLineEntry): boolean {
  if (entry.collapsibleParents.some((details) => !(details as HTMLDetailsElement).open)) return false;
  const style = entry.element.ownerDocument.defaultView?.getComputedStyle(entry.element);
  if (style && (style.display === "none" || style.visibility === "hidden")) return false;
  const rect = entry.element.getBoundingClientRect();
  return rect.height !== 0 && rect.width !== 0;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/**
 * The box a line maps onto.
 *
 * The `querySelector` branch is what makes stamping a container survivable: a `<blockquote>` or a
 * loose `<li>` contains a stamped child whose box it wraps, so measuring the container whole would
 * give two entries with the same top and wildly different heights. Truncating the container to the
 * space *above* its first mapped child turns it into a thin anchor at its own top and leaves the
 * height to the child - which is exactly the non-decreasing sequence the search needs.
 */
export function elementBounds(entry: CodeLineEntry, geometry: PreviewGeometry): Bounds {
  const rect = entry.element.getBoundingClientRect();
  const top = rect.top - geometry.containerTop;
  if (entry.codeElement) return { top, height: rect.height };
  const child = entry.element.querySelector(`.${CODE_LINE_CLASS}`);
  if (child) {
    const childTop = child.getBoundingClientRect().top - geometry.containerTop;
    // At least 1px: a zero-height anchor is indistinguishable from "the offset is past this
    // element" and makes the search step over it.
    return { top, height: Math.max(1, childTop - top) };
  }
  return { top, height: rect.height };
}

/**
 * The interior of a fence - its box less the `<pre>`'s own padding.
 *
 * Interpolating across the padded box would put the first line of code a padding-height below where
 * it is drawn, which on a 8px-padded block is most of a line of drift on a short fence.
 */
export function codeBounds(entry: CodeLineEntry, geometry: PreviewGeometry): Bounds {
  const bounds = elementBounds(entry, geometry);
  if (!entry.codeElement) return bounds;
  const style = entry.element.ownerDocument.defaultView?.getComputedStyle(entry.element);
  const paddingTop = parseFloat(style?.paddingTop ?? "") || 0;
  const paddingBottom = parseFloat(style?.paddingBottom ?? "") || 0;
  return { top: bounds.top + paddingTop, height: bounds.height - paddingTop - paddingBottom };
}

// ---------------------------------------------------------------------------
// Editor -> preview
// ---------------------------------------------------------------------------

interface Bracket {
  previous?: CodeLineEntry;
  next?: CodeLineEntry;
}

/** The entries a source line falls between. VS Code's `getElementsForSourceLine`. */
export function elementsForSourceLine(line: number, entries: readonly CodeLineEntry[]): Bracket {
  const target = Math.floor(line);
  let previous = entries[0];
  for (const entry of entries) {
    if (entry.line === target) return { previous: entry };
    if (entry.line > target) return { previous, next: entry };
    previous = entry;
  }
  return { previous };
}

/**
 * The preview `scrollTop` that puts `line` at the top of the pane, or `undefined` when there is
 * nothing to align to.
 *
 * `undefined` rather than 0 for the empty case: 0 is a legitimate answer for line 0 and the caller
 * has to be able to tell "put the pane at the top" apart from "this document has no anchors".
 */
export function scrollOffsetForLine(
  line: number,
  entries: readonly CodeLineEntry[],
  geometry: PreviewGeometry,
): number | undefined {
  // Only the synthetic root entry: nothing was stamped, so there is nothing to align.
  if (entries.length < 2) return undefined;
  if (line <= 0) return 0;
  const { previous, next } = elementsForSourceLine(line, entries);
  if (!previous) return undefined;
  const bounds = elementBounds(previous, geometry);
  const base = geometry.scrollTop;

  if (previous.endLine !== undefined && previous.endLine > previous.line) {
    if (line < previous.endLine) {
      // Inside the fence: interpolate against the code's own box, not the padded one.
      const interior = codeBounds(previous, geometry);
      const progress = (line - previous.line) / (previous.endLine - previous.line);
      return clampNonNegative(base + interior.top + interior.height * progress);
    }
    if (next && next.line !== previous.line) {
      return clampNonNegative(betweenBlocks(line, previous.endLine, next, bounds, base, geometry));
    }
    return clampNonNegative(base + bounds.top + bounds.height);
  }

  if (next && next.line !== previous.line) {
    return clampNonNegative(betweenBlocks(line, previous.line, next, bounds, base, geometry));
  }
  // No following anchor (the last block, or two blocks that start on the same line): the only
  // defined interpolation left is the line's own fractional part within this block.
  const fraction = line - Math.floor(line);
  return clampNonNegative(base + bounds.top + bounds.height * fraction);
}

/** The gap between the bottom of one block and the top of the next, interpolated by line. */
function betweenBlocks(
  line: number,
  fromLine: number,
  next: CodeLineEntry,
  bounds: Bounds,
  base: number,
  geometry: PreviewGeometry,
): number {
  const progress = (line - fromLine) / (next.line - fromLine);
  const bottom = base + bounds.top + bounds.height;
  const nextTop = base + next.element.getBoundingClientRect().top - geometry.containerTop;
  return bottom + progress * (nextTop - bottom);
}

function clampNonNegative(value: number): number {
  // `Math.max(0, …)`, not VS Code's `Math.max(1, …)`; see the header. NaN cannot reach `scrollTop`
  // from here either - it would be silently ignored and look like sync being unwired.
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

// ---------------------------------------------------------------------------
// Preview -> editor
// ---------------------------------------------------------------------------

/**
 * The visible entries bracketing a content offset, found by binary search. VS Code's
 * `getLineElementsAtPageOffset`.
 *
 * Only *visible* entries take part: an element inside a closed `<details>` has a zero-height box
 * wherever its parent happens to be, and including it makes the search's comparison meaningless
 * for every element after it.
 */
export function lineElementsAtOffset(
  offset: number,
  entries: readonly CodeLineEntry[],
  geometry: PreviewGeometry,
): Bracket {
  const visible = entries.filter(isEntryVisible);
  if (visible.length === 0) return {};
  const position = offset - geometry.scrollTop;
  let low = -1;
  let high = visible.length - 1;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    const bounds = elementBounds(visible[middle]!, geometry);
    if (bounds.top + bounds.height >= position) high = middle;
    else low = middle;
  }
  const candidate = visible[high]!;
  const bounds = elementBounds(candidate, geometry);
  /**
   * Two quirks below are **inherited verbatim** from VS Code and kept on purpose, because departing
   * from the port would be inventing an algorithm rather than porting one. Both are recorded so a
   * future reader knows they were seen rather than missed:
   *
   * - `high > 1`, not `high >= 1`, on the second branch. Index 0 is the synthetic root anchor, so
   *   the *first* mapped block never gets a `next` and is interpolated within itself instead of
   *   towards the block after it. The error is bounded by that one block.
   * - The search compares `bottom >= position` while the branch below compares `bottom > position`.
   *   At an offset landing exactly on an element's bottom pixel the element is returned with no
   *   `next`, one CSS pixel lower it is returned with one - a discontinuity a fraction of a pixel
   *   wide. Nothing in the wired flow lands there deterministically, and the guard suppresses the
   *   echo either way.
   */
  if (high >= 1 && bounds.top > position) return { previous: visible[low], next: candidate };
  if (high > 1 && high < visible.length && bounds.top + bounds.height > position) {
    return { previous: candidate, next: visible[high + 1] };
  }
  return { previous: candidate };
}

/**
 * The (fractional, 0-based) source line at a preview content offset, or `null` when the document
 * has no anchors.
 *
 * The fence branch is the interesting one: an offset inside the code's own box interpolates across
 * `line..endLine`, an offset *below* it (in the `<pre>`'s bottom padding, or in the gap before the
 * next block) interpolates from `endLine` to the next block's line, and an offset above it - which
 * only happens in the `<pre>`'s top padding - falls through to the ordinary between-blocks rule.
 */
export function lineAtOffset(
  offset: number,
  entries: readonly CodeLineEntry[],
  geometry: PreviewGeometry,
): number | null {
  if (entries.length < 2) return null;
  const { previous, next } = lineElementsAtOffset(offset, entries, geometry);
  if (!previous) return null;
  // The synthetic entry above the first block: everything in it is line 0, never a negative line.
  if (previous.line < 0) return 0;

  const bounds = elementBounds(previous, geometry);
  const fromTop = offset - geometry.scrollTop - bounds.top;

  if (previous.endLine !== undefined && previous.endLine > previous.line) {
    const interior = codeBounds(previous, geometry);
    const fromCode = offset - geometry.scrollTop - interior.top;
    if (fromCode >= 0 && fromCode <= interior.height) {
      const progress = interior.height > 0 ? fromCode / interior.height : 0;
      return previous.line + progress * (previous.endLine - previous.line);
    }
    if (next && fromCode > interior.height) {
      const overflow = fromCode - interior.height;
      const gap = elementBounds(next, geometry).top - (interior.top + interior.height);
      // A zero or negative gap is a next block that starts where this one ended; there is no
      // interval to interpolate across, so the answer is the fence's own end.
      if (gap <= 0) return previous.endLine;
      return previous.endLine + (overflow / gap) * (next.line - previous.endLine);
    }
    // fromCode < 0: inside the `<pre>`'s top padding. Falls through.
  }

  if (next) {
    const span = elementBounds(next, geometry).top - bounds.top;
    // Coincident tops: a zero-width interval, so snap to `previous` rather than divide by zero.
    if (span <= 0) return previous.line;
    return previous.line + (fromTop / span) * (next.line - previous.line);
  }
  if (bounds.height <= 0) return previous.line;
  return previous.line + fromTop / bounds.height;
}
