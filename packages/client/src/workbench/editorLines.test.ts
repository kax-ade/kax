import { describe, expect, it } from "vitest";
import { lineAtScrollTop, scrollTopForLine, type LineTops } from "./editorLines.js";

/**
 * The editor half of scroll sync, against geometry a real editor produces but a jsdom test cannot:
 * a fold (several lines reporting one top), a wrapped line (one line taller than a line-height) and
 * the two ends of the document.
 *
 * Every case here is one the naive implementation - `scrollTop / lineHeight` - gets wrong, which is
 * the point: a test that only exercised evenly spaced lines would pass against arithmetic this
 * module exists to replace.
 */

/** `tops[i]` is the pixel top of 1-based line `i + 1`. */
function tops(values: readonly number[], contentHeight: number): LineTops {
  return {
    lineCount: () => values.length,
    topForLine: (line) => values[Math.min(values.length, Math.max(1, line)) - 1]!,
    contentHeight: () => contentHeight,
  };
}

describe("lines to pixels, evenly spaced", () => {
  const plain = tops([0, 20, 40, 60], 80);

  it("interpolates within a line and round-trips", () => {
    expect(lineAtScrollTop(plain, 0)).toBe(0);
    expect(lineAtScrollTop(plain, 30)).toBe(1.5);
    expect(scrollTopForLine(plain, 1.5)).toBe(30);
  });

  it("clamps above the first line instead of reporting a negative one", () => {
    expect(lineAtScrollTop(plain, -40)).toBe(0);
    expect(scrollTopForLine(plain, -3)).toBe(0);
  });

  it("clamps at the bottom instead of extrapolating past the document", () => {
    // The bottom of the last line, not "line 40" - which is what dividing by a line height gives.
    expect(lineAtScrollTop(plain, 1_000_000)).toBe(4);
  });
});

describe("folded lines", () => {
  /**
   * Lines 3-6 collapsed into the row line 3 occupies: four lines, one top. The map has no inverse
   * here, so the question is only which of the four is reported - and it has to be the *first*, or
   * scrolling into a fold and back out again lands somewhere different from where it started.
   */
  const folded = tops([0, 20, 40, 40, 40, 40, 60], 80);

  it("resolves a fold to its first line, not its last", () => {
    expect(lineAtScrollTop(folded, 40)).toBe(2);
  });

  it("treats the fold as a single anchor, so the fraction stays inside one row", () => {
    expect(lineAtScrollTop(folded, 50)).toBe(2.5);
    expect(lineAtScrollTop(folded, 59)).toBeCloseTo(2.95, 5);
  });

  it("scrolls to the fold's own top for any line inside it", () => {
    expect(scrollTopForLine(folded, 2)).toBe(40);
    expect(scrollTopForLine(folded, 4)).toBe(40);
    expect(scrollTopForLine(folded, 5)).toBe(40);
  });
});

describe("wrapped lines", () => {
  /** Line 3 wraps to three visual rows: 20px tall lines except that one, which is 60. */
  const wrapped = tops([0, 20, 40, 100, 120], 140);

  it("interpolates across the whole wrapped block rather than one line-height", () => {
    // Halfway down the wrapped block is halfway through *line 3*, i.e. 2.5 zero-based. Treating a
    // row as a line would say 3.5 and land a whole line too far.
    expect(lineAtScrollTop(wrapped, 70)).toBe(2.5);
    expect(scrollTopForLine(wrapped, 2.5)).toBe(70);
  });

  it("still resolves the lines around it exactly", () => {
    expect(lineAtScrollTop(wrapped, 40)).toBe(2);
    expect(lineAtScrollTop(wrapped, 100)).toBe(3);
  });
});

describe("degenerate geometry", () => {
  /**
   * A model with no lines. Monaco's own `getTopForLineNumber` **throws** on an out-of-range line,
   * so the fake does too - without that, "returns 0" is satisfied by arithmetic that ran on
   * `undefined` and happened to land on 0, and the guard being tested could be deleted unnoticed.
   */
  it("answers 0 for an empty model rather than asking it for line 1", () => {
    const empty: LineTops = {
      lineCount: () => 0,
      topForLine: (line) => {
        throw new Error(`no such line: ${line}`);
      },
      contentHeight: () => 0,
    };
    expect(lineAtScrollTop(empty, 100)).toBe(0);
    expect(scrollTopForLine(empty, 4)).toBe(0);
  });

  it("survives a NaN scroll position", () => {
    const plain = tops([0, 20, 40], 60);
    expect(lineAtScrollTop(plain, Number.NaN)).toBe(0);
    expect(scrollTopForLine(plain, Number.NaN)).toBe(0);
  });

  it("does not run off the end when every line reports the same top", () => {
    const collapsed = tops([0, 0, 0, 0], 0);
    expect(lineAtScrollTop(collapsed, 0)).toBe(0);
    expect(lineAtScrollTop(collapsed, 50)).toBe(0);
  });
});
