import { describe, expect, it } from "vitest";
import { TOOLTIP_MAX_CHARS, truncateForTooltip } from "./tooltip";

describe("truncateForTooltip", () => {
  it("returns a short title unchanged", () => {
    expect(truncateForTooltip("Fix the transport race")).toBe("Fix the transport race");
  });

  it("cuts a 2,000-character title to the cap with an ellipsis", () => {
    const long = "word ".repeat(400).trim();
    const out = truncateForTooltip(long);
    expect(Array.from(out).length).toBeLessThanOrEqual(TOOLTIP_MAX_CHARS);
    expect(out.endsWith("…")).toBe(true);
    expect(long.startsWith(out.slice(0, -1))).toBe(true);
  });

  it("keeps a string exactly at the cap whole", () => {
    const exact = "a".repeat(TOOLTIP_MAX_CHARS);
    expect(truncateForTooltip(exact)).toBe(exact);
  });

  it("collapses newlines so a pasted prompt cannot make a tall tooltip", () => {
    expect(truncateForTooltip("first line\n\n\nsecond line")).toBe("first line second line");
  });

  it("does not split a surrogate pair at the boundary", () => {
    const out = truncateForTooltip("😀".repeat(300), 10);
    expect(out).toBe(`${"😀".repeat(9)}…`);
  });
});
