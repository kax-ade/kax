/**
 * #750 row 7: a KaTeX load that fails is *said*, with a reload (a failed `import()` is remembered
 * until one), instead of raw TeX with nothing but a console line.
 *
 * Its own file because the failure is a module-level cache: once `./math.js` has rejected in a test
 * file, every later document there gets the same rejection.
 */
import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./math.js", () => {
  throw new Error("Failed to fetch dynamically imported module: math.js");
});

import { MarkdownContent, MATH_UNAVAILABLE } from "./Markdown.js";
import { resetWorkbenchProblems, workbenchProblems } from "../../workbench/problems.js";

describe("a formula renderer that does not load", () => {
  afterEach(() => {
    resetWorkbenchProblems();
    vi.restoreAllMocks();
  });

  it("keeps the TeX on screen and says why, offering a reload", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(<MarkdownContent variant="document" text={"$$E = mc^2$$"} />);
    await waitFor(() => {
      const problem = workbenchProblems().find((held) => held.id === MATH_UNAVAILABLE);
      expect(problem?.offerReload).toBe(true);
      expect(problem?.detail).not.toBe("");
    });
    expect(container.textContent).toContain("E = mc^2");
  });

  /** The failure is cached; every later document with a `$` must not re-raise a dismissed card. */
  it("says it once per page, not once per document", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    resetWorkbenchProblems();
    render(<MarkdownContent variant="document" text={"costs $5"} />);
    render(<MarkdownContent variant="document" text={"and $$x$$"} />);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(workbenchProblems()).toEqual([]);
  });
});
