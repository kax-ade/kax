/**
 * {@link Highlight} against ranges a well-behaved daemon would not send.
 *
 * The offsets come from another process, so this is the seam where a peer's off-by-one becomes the
 * client's problem. The contract the header states is *clamp, do not throw* - and the two cases
 * below are the halves of it that are easy to get wrong in opposite directions: a range that
 * straddles the excerpt must still mark the part that is really inside it, and a range that is not
 * a pair of numbers at all must be dropped without taking the excerpt down with it.
 */

import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import type { SearchRangeMsg } from "@kax/protocol";
import { Highlight } from "./SearchResults.js";

const EXCERPT = "the deploy went out at noon";

function marks(ranges: readonly SearchRangeMsg[]) {
  const { container } = render(<Highlight text={EXCERPT} ranges={ranges} />);
  return {
    text: container.textContent,
    marked: [...container.querySelectorAll("mark")].map((node) => node.textContent),
  };
}

describe("Highlight", () => {
  it("marks the part of a straddling range that is really inside the excerpt", () => {
    // Not a fabrication: the three characters inside the string are exactly the ones that matched,
    // so clamping reads the range honestly rather than dropping a real hit.
    const { text, marked } = marks([{ start: -2, len: 5 }]);
    expect(text).toBe(EXCERPT);
    expect(marked).toEqual(["the"]);
  });

  it("drops a non-finite range without swallowing the rest of the excerpt", () => {
    // Clamping cannot rescue one: `Math.min(NaN, len)` is NaN, `NaN <= NaN` is false so the range
    // is not skipped either, and the running offset becomes NaN for good - after which the tail of
    // the excerpt is never rendered. One malformed range would blank the text it was marking.
    const { text, marked } = marks([
      { start: Number.NaN, len: 3 },
      { start: 4, len: 6 },
    ]);
    expect(text).toBe(EXCERPT);
    expect(marked).toEqual(["deploy"]);
  });
});

// Every hit in one session used to carry the same accessible name ("open relay rollout"), so arrowing
// through a session's matches announced one sentence over and over. Each is named by its own words.
describe("hit names", () => {
  it("tells two hits in the same session apart", async () => {
    const { screen } = await import("@testing-library/react");
    const { SearchResults } = await import("./SearchResults.js");
    const base = {
      sessionId: "s-1", machineId: "m-1", vendor: "claude", ts: "2026-08-20T10:00:00.000Z",
      author: "user", kind: "user_message", has: [], ranges: [], score: 1, sessionName: "relay rollout",
    } as const;
    render(
      <SearchResults
        hits={[{ ...base, excerpt: "the deploy went out at noon" }, { ...base, ts: "2026-08-20T11:00:00.000Z", excerpt: "rolled the deploy back" }] as never}
        machineName={() => "Studio"}
        onOpen={() => undefined}
      />,
    );
    const names = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));
    expect(new Set(names).size).toBe(2);
    expect(names[0]).toMatch(/^open relay rollout, match 1: /);
  });

  it("names a hit by the words around its match, cut on code points", async () => {
    const { hitSnippet } = await import("./SearchResults.js");
    const prefix = " ".repeat(120) + "🚀" + "x".repeat(19);
    expect(hitSnippet({ excerpt: prefix + "deploy", ranges: [{ start: prefix.length, len: 6 }] }))
      .toBe(prefix.trim() + "deploy");
    const long = "x".repeat(200) + " the deploy 🚀 went out";
    const snippet = hitSnippet({ excerpt: long, ranges: [{ start: 205, len: 6 }] });
    expect(snippet).toContain("deploy");
    expect(snippet.startsWith("…")).toBe(true);
    // No lone surrogate: the rocket survives whole or not at all.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(snippet)).toBe(false);
  });
});
