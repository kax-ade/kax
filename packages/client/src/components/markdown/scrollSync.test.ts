import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectCodeLines,
  elementBounds,
  isEntryVisible,
  lineAtOffset,
  previewGeometry,
  scrollOffsetForLine,
} from "./scrollSync.js";

/**
 * The ported algorithm, against geometry jsdom cannot produce.
 *
 * jsdom has no layout: every `getBoundingClientRect` is zeros and every `scrollTop` is a no-op. So
 * this file installs both. That is a real risk - a harness can fabricate a world in which broken
 * code looks right - so the fabrication is kept to exactly two facts per element (its top in
 * *content* coordinates and its height) and everything else is the production path: the container's
 * own rect, the viewport translation, `getComputedStyle` for padding, and the real DOM walk.
 *
 * The `scrollTop` shim in particular is what makes the container-relative port testable at all: the
 * conversion under test is `content = scrollTop + (rect.top - containerRect.top)`, and a harness
 * where `scrollTop` is always 0 would exercise half of it.
 */

interface Box {
  top: number;
  height: number;
}

function rect(top: number, height: number): DOMRect {
  return {
    top,
    height,
    bottom: top + height,
    left: 0,
    right: 200,
    width: 200,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

/** A scroll container with a real `scrollTop`, and elements positioned in content coordinates. */
function layout(html: string, boxes: Record<string, Box>, viewport = 200) {
  const container = document.createElement("div");
  container.innerHTML = `<div data-markdown="document">${html}</div>`;
  document.body.append(container);
  const content = container.firstElementChild as HTMLElement;

  let scrollTop = 0;
  let limit = Number.POSITIVE_INFINITY;
  Object.defineProperty(container, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.max(0, Math.min(value, limit));
    },
  });
  // The container itself sits at the top of the viewport; everything else is measured from it.
  container.getBoundingClientRect = () => rect(0, viewport);
  for (const [selector, box] of Object.entries(boxes)) {
    for (const element of content.querySelectorAll(selector)) {
      (element as HTMLElement).getBoundingClientRect = () => rect(box.top - scrollTop, box.height);
    }
  }
  // The content root doubles as the `line: -1` anchor; give it the whole document's box.
  const bottom = Math.max(...Object.values(boxes).map((box) => box.top + box.height), 0);
  content.getBoundingClientRect = () => rect(0 - scrollTop, bottom);
  return {
    container,
    content,
    setScrollLimit(max: number) {
      limit = max;
    },
  };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("building the line map", () => {
  /**
   * The `<ul>` and the bare `<pre>` are stamped here **on purpose**, even though the plugin does
   * not stamp them. The drop is a guarantee this module makes on its own - it is the code whose
   * binary search breaks if a container's coincident box gets in, so it must hold whatever the
   * stamping side does or a future plugin change silently corrupts the map.
   */
  it("keeps the mapped blocks, drops the containers, and leads with the root anchor", () => {
    const { content } = layout(
      `<h1 class="code-line" data-line="0">t</h1>
       <ul class="code-line" data-line="2"><li class="code-line" data-line="2">a</li></ul>
       <pre class="code-line" data-line="4"><code class="code-line" data-line="4" data-end-line="7">x</code></pre>`,
      { h1: { top: 0, height: 30 }, ul: { top: 30, height: 20 }, li: { top: 30, height: 20 }, pre: { top: 50, height: 60 } },
    );
    const entries = collectCodeLines(content);
    expect(entries.map((entry) => [entry.element.tagName, entry.line])).toEqual([
      ["DIV", -1],
      ["H1", 0],
      ["LI", 2],
      // The fence is entered through its `<code>` but *mapped* as the `<pre>` that draws it.
      ["PRE", 4],
    ]);
    expect(entries[3]!.codeElement?.tagName).toBe("CODE");
    expect(entries[3]!.endLine).toBe(7);
  });

  /**
   * GFM renders footnote definitions in reference order at the end of the document, so a document
   * that references `[^2]` first emits a decreasing line sequence - and a binary search over a
   * non-monotone key does not fail, it answers wrongly.
   */
  it("drops an element whose line goes backwards, and says so", () => {
    const complain = vi.spyOn(console, "error").mockImplementation(() => {});
    const { content } = layout(
      `<p class="code-line" data-line="0">a</p>
       <p class="code-line" data-line="9">b</p>
       <p class="code-line" data-line="4">c</p>`,
      { p: { top: 0, height: 20 } },
    );
    expect(collectCodeLines(content).map((entry) => entry.line)).toEqual([-1, 0, 9]);
    expect(complain).toHaveBeenCalledOnce();
  });

  it("ignores a stamp that is not a number", () => {
    const { content } = layout(`<p class="code-line" data-line="soon">a</p>`, { p: { top: 0, height: 20 } });
    expect(collectCodeLines(content).map((entry) => entry.line)).toEqual([-1]);
  });
});

describe("element bounds", () => {
  /**
   * The mechanism that makes stamping a container survivable: a `<blockquote>` wrapping a stamped
   * `<p>` is truncated to the space above the child, so the two entries do not both claim the same
   * 60 pixels. Without it the sequence is not non-decreasing in height-adjusted position and the
   * binary search steps over whichever came first.
   */
  it("truncates a container to the space above its first mapped child", () => {
    const { content } = layout(
      `<blockquote class="code-line" data-line="4"><p class="code-line" data-line="4">q</p></blockquote>`,
      { blockquote: { top: 100, height: 60 }, p: { top: 108, height: 44 } },
    );
    const entries = collectCodeLines(content);
    const geometry = previewGeometry(content.parentElement as HTMLElement);
    expect(elementBounds(entries[1]!, geometry)).toEqual({ top: 100, height: 8 });
    expect(elementBounds(entries[2]!, geometry)).toEqual({ top: 108, height: 44 });
  });

  it("never gives a container zero height, which would make the search step over it", () => {
    const { content } = layout(
      `<blockquote class="code-line" data-line="4"><p class="code-line" data-line="4">q</p></blockquote>`,
      { blockquote: { top: 100, height: 60 }, p: { top: 100, height: 60 } },
    );
    const geometry = previewGeometry(content.parentElement as HTMLElement);
    expect(elementBounds(collectCodeLines(content)[1]!, geometry).height).toBe(1);
  });
});

describe("visibility", () => {
  it("skips an element inside a closed details, and admits it once open", () => {
    const { content } = layout(
      `<details><p class="code-line" data-line="3">hidden</p></details>`,
      { p: { top: 40, height: 20 } },
    );
    const entry = collectCodeLines(content)[1]!;
    expect(isEntryVisible(entry)).toBe(false);
    (content.querySelector("details") as HTMLDetailsElement).open = true;
    expect(isEntryVisible(entry)).toBe(true);
  });

  it("skips a zero-height box and a display:none one", () => {
    const { content } = layout(
      `<p class="code-line" data-line="0">a</p><p class="code-line" data-line="1">b</p>`,
      {},
    );
    const [, flat, hidden] = collectCodeLines(content);
    flat!.element.getBoundingClientRect = () => rect(0, 0);
    hidden!.element.getBoundingClientRect = () => rect(0, 20);
    hidden!.element.style.display = "none";
    expect(isEntryVisible(flat!)).toBe(false);
    expect(isEntryVisible(hidden!)).toBe(false);
  });
});

/** Three paragraphs at lines 0, 10 and 20; 20px tall, 40px apart. */
function threeParagraphs() {
  const built = layout(
    `<p class="code-line" data-line="0" id="a">a</p>
     <p class="code-line" data-line="10" id="b">b</p>
     <p class="code-line" data-line="20" id="c">c</p>`,
    { "#a": { top: 0, height: 20 }, "#b": { top: 60, height: 20 }, "#c": { top: 120, height: 20 } },
  );
  return { ...built, entries: collectCodeLines(built.content) };
}

describe("editor to preview", () => {
  it("puts an anchored line at its element's top", () => {
    const { container, entries } = threeParagraphs();
    expect(scrollOffsetForLine(10, entries, previewGeometry(container))).toBe(60);
  });

  it("interpolates a line between two blocks across the gap between them", () => {
    const { container, entries } = threeParagraphs();
    // Line 5 is halfway from line 0 to line 10; the interval is the 40px from the bottom of `a`
    // (20) to the top of `b` (60), so the answer is 40 - not 30, which is what interpolating from
    // top to top would give.
    expect(scrollOffsetForLine(5, entries, previewGeometry(container))).toBe(40);
  });

  it("keeps working once the container has been scrolled", () => {
    const { container, entries } = threeParagraphs();
    container.scrollTop = 55;
    // The answer is a content coordinate and must not move with the viewport.
    expect(scrollOffsetForLine(10, entries, previewGeometry(container))).toBe(60);
  });

  it("goes to the very top for line 0 and above", () => {
    const { container, entries } = threeParagraphs();
    expect(scrollOffsetForLine(0, entries, previewGeometry(container))).toBe(0);
    expect(scrollOffsetForLine(-4, entries, previewGeometry(container))).toBe(0);
  });

  /**
   * The one place VS Code's `Math.max(1, target)` is observable: a document whose first block does
   * not start on line 0 - a file with front matter, or any `.md` opened at an offset. Their floor
   * would answer 1 here and make exact top alignment impossible, biasing every such document by a
   * pixel forever. (`line <= 0` returns early, so a test on line 0 alone proves nothing about it.)
   */
  it("aligns exactly on a first block that does not start at line 0", () => {
    const built = layout(`<p class="code-line" data-line="2" id="a">a</p>`, {
      "#a": { top: 0, height: 20 },
    });
    const entries = collectCodeLines(built.content);
    expect(scrollOffsetForLine(2, entries, previewGeometry(built.container))).toBe(0);
  });

  it("interpolates inside the last block rather than extrapolating past it", () => {
    const { container, entries } = threeParagraphs();
    expect(scrollOffsetForLine(20.5, entries, previewGeometry(container))).toBe(130);
    expect(scrollOffsetForLine(400, entries, previewGeometry(container))).toBe(120);
  });

  it("does nothing at all for a document with no mapped blocks", () => {
    const { container, content } = layout(`<p>unstamped</p>`, { p: { top: 0, height: 20 } });
    expect(scrollOffsetForLine(4, collectCodeLines(content), previewGeometry(container))).toBeUndefined();
  });

  it("falls back to the fractional rule when the next block starts on the same line", () => {
    const built = layout(
      `<li class="code-line" data-line="4" id="i">x</li><p class="code-line" data-line="4" id="p">x</p>`,
      { "#i": { top: 40, height: 30 }, "#p": { top: 40, height: 30 } },
    );
    const entries = collectCodeLines(built.content);
    // An exact hit on line 4 lands on the first entry's top; the fraction moves inside its box.
    expect(scrollOffsetForLine(4, entries, previewGeometry(built.container))).toBe(40);
    expect(scrollOffsetForLine(4.5, entries, previewGeometry(built.container))).toBe(55);
  });
});

/** A fence at lines 4-9, 80px tall with 8px of padding, followed by a paragraph at line 12. */
function fenceDocument() {
  const built = layout(
    `<p class="code-line" data-line="0" id="a">a</p>
     <pre id="f" style="padding-top:8px;padding-bottom:8px"><code class="code-line" data-line="4" data-end-line="9">x</code></pre>
     <p class="code-line" data-line="12" id="b">b</p>`,
    { "#a": { top: 0, height: 20 }, "#f": { top: 40, height: 80 }, "#b": { top: 140, height: 20 } },
  );
  return { ...built, entries: collectCodeLines(built.content) };
}

describe("fences", () => {
  it("interpolates inside the code, against the padding-adjusted box", () => {
    const { container, entries } = fenceDocument();
    const geometry = previewGeometry(container);
    // The interior runs 48..112. Line 4 is its top; line 6.5 is halfway (five lines of range).
    expect(scrollOffsetForLine(4, entries, geometry)).toBe(48);
    expect(scrollOffsetForLine(6.5, entries, geometry)).toBe(80);
  });

  it("interpolates from the fence's end to the next block across the gap", () => {
    const { container, entries } = fenceDocument();
    // Lines 9..12 span the 20px from the bottom of the `<pre>` (120) to the top of `b` (140).
    expect(scrollOffsetForLine(10.5, entries, previewGeometry(container))).toBe(130);
  });

  it("reads a position inside the code back as a line inside the fence", () => {
    const { container, entries } = fenceDocument();
    expect(lineAtOffset(80, entries, previewGeometry(container))).toBe(6.5);
  });

  /**
   * The reverse measures the gap from the **interior**'s bottom (112) while the forward measures it
   * from the `<pre>`'s (120), so the two are not inverses across a fence's bottom padding either.
   * Same asymmetry as between blocks, same reason for keeping it - see the note below.
   */
  it("reads a position in the gap below the fence back as a line after it", () => {
    const { container, entries } = fenceDocument();
    expect(lineAtOffset(130, entries, previewGeometry(container))).toBeCloseTo(10.93, 2);
  });
});

describe("preview to editor", () => {
  it("converts an anchored position back to its own line", () => {
    const { container, entries } = threeParagraphs();
    expect(lineAtOffset(60, entries, previewGeometry(container))).toBe(10);
  });

  /**
   * **The two directions are not inverses, and that is VS Code's behaviour, deliberately kept.**
   *
   * Forward interpolates across the *gap* (bottom of `previous` to top of `next`); reverse
   * interpolates top-to-top. So line 5 goes to 40px and 40px comes back as 6.67. Recorded as a test
   * rather than corrected, for two reasons: making them mutual inverses would be inventing an
   * algorithm rather than porting one, and the round trip never happens in the wired flow - a
   * programmatic scroll takes the far side's guard, so a conversion is never fed back through
   * itself. What would make it visible is the guard failing, which `syncDriver.test.ts` covers
   * directly.
   *
   * The size of the discrepancy is bounded by how far apart the anchors are: real documents stamp a
   * block every few lines, where this is a fraction of a line.
   */
  it("is not the exact inverse of the forward direction, by inheritance", () => {
    const { container, entries } = threeParagraphs();
    expect(lineAtOffset(40, entries, previewGeometry(container))).toBeCloseTo(20 / 3, 6);
  });

  it("survives a scrolled container, which is the only way it is ever called", () => {
    const built = threeParagraphs();
    built.container.scrollTop = 60;
    expect(lineAtOffset(60, built.entries, previewGeometry(built.container))).toBe(10);
  });

  it("answers 0 above the first block instead of a negative line", () => {
    const { container, entries } = threeParagraphs();
    expect(lineAtOffset(0, entries, previewGeometry(container))).toBe(0);
  });

  it("answers null for a document with no mapped blocks", () => {
    const { container, content } = layout(`<p>unstamped</p>`, { p: { top: 0, height: 20 } });
    expect(lineAtOffset(10, collectCodeLines(content), previewGeometry(container))).toBeNull();
  });

  it("snaps to the earlier block when two blocks share a top", () => {
    const built = layout(
      `<p class="code-line" data-line="0" id="a">a</p>
       <p class="code-line" data-line="2" id="b">b</p>
       <div class="code-line" data-line="4" id="c">c</div>
       <p class="code-line" data-line="7" id="d">d</p>`,
      {
        "#a": { top: 0, height: 20 },
        "#b": { top: 20, height: 20 },
        "#c": { top: 40, height: 30 },
        "#d": { top: 40, height: 30 },
      },
    );
    const line = lineAtOffset(45, collectCodeLines(built.content), previewGeometry(built.container));
    // A zero-width interval: anything but a snap here is a division by zero, i.e. NaN or Infinity,
    // and a NaN assigned to `scrollTop` is silently ignored - sync that looks unwired.
    expect(line).toBe(4);
  });

  /**
   * The collapsed element is given a real box on purpose, so the *only* thing excluding it is the
   * `<details>` check. With it, the offset brackets the two visible blocks around it (9.75); without
   * it, the closed element wins the search and the answer is its own line.
   */
  it("skips an element inside a closed details when searching", () => {
    const built = layout(
      `<p class="code-line" data-line="0" id="a">a</p>
       <p class="code-line" data-line="3" id="p">p</p>
       <details><p class="code-line" data-line="5" id="h">hidden</p></details>
       <p class="code-line" data-line="9" id="b">b</p>
       <p class="code-line" data-line="12" id="c">c</p>`,
      {
        "#a": { top: 0, height: 20 },
        "#p": { top: 20, height: 20 },
        "#h": { top: 40, height: 20 },
        "#b": { top: 40, height: 20 },
        "#c": { top: 60, height: 20 },
      },
    );
    const entries = collectCodeLines(built.content);
    expect(lineAtOffset(45, entries, previewGeometry(built.container))).toBe(9.75);
    // And once it opens, it is back in the map and the answer changes.
    (built.content.querySelector("details") as HTMLDetailsElement).open = true;
    expect(lineAtOffset(45, entries, previewGeometry(built.container))).toBe(5);
  });
});
