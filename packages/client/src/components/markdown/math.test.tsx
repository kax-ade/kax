import { describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { MarkdownContent, mightContainMath } from "./Markdown.js";

/**
 * Maths, and the three things about it that are not "does KaTeX work".
 *
 * 1. It is **not loaded** for a document that has none, which is nearly all of them.
 * 2. `trust: false` holds, so a formula cannot be a way to smuggle an anchor or an image past the
 *    no-raw-HTML rule the rest of this renderer is built on.
 * 3. A transcript full of `$PATH` is not a transcript full of equations.
 */

/** testing-library's own `waitFor` timeout, which is the budget the load must not be charged to. */
const WAIT_FOR_DEFAULT = 1000;
/** What the delayed-load test below costs the plugin import - comfortably over that budget. */
const SLOWER_THAN_WAIT_FOR_DEFAULT = 1500;

async function mountMath(text: string, variant: "compact" | "document" = "document") {
  /**
   * `./math.js` is resolved **before** the render, so the `waitFor` below is a budget for a React
   * round-trip rather than for a module load.
   *
   * That load is the entire cost of the first of these calls, and it is not small: measured across
   * the client suite it took 400-570 ms of testing-library's 1000 ms default against 8-60 ms for
   * every later call in the file, and 1.3-4.5 s once the machine was contended. Charged to
   * `waitFor` it was a false red whose DOM showed unrendered TeX - the plugins had not arrived, not
   * failed to render (#199). Importing here costs nothing after the first call, and the component
   * still performs its own dynamic `import()`, so the math-free first paint is unchanged.
   */
  await import("./math.js");
  const view = render(<MarkdownContent variant={variant} text={text} />);
  // The plugins arrive through a dynamic import, so the first paint has no maths in it by design.
  await waitFor(() => expect(view.container.querySelector("[data-markdown-math]")).not.toBeNull());
  return view;
}

/**
 * The plugin load itself, which is the one thing above that a timing assertion can get wrong.
 *
 * The only honest way to hold `mountMath` to it is to make the load slower than the budget it used
 * to be charged to: `./math.js` is imported dynamically and never statically, so a mock registered
 * here reaches the renderer's own `import()` as well as the helper's.
 *
 * The pair of assertions is the whole argument, and it does not rest on where in the file this sits:
 * the call **outlasted** `waitFor`'s budget, and the `waitFor` inside it nevertheless succeeded, so
 * the time went somewhere that budget was not paying for. Delete the import from `mountMath` and the
 * second half stops holding. Declared first only because that also makes this the *cold* load, which
 * is the shape the real failure had.
 */
describe("waiting for the plugins to arrive", () => {
  it(
    "typesets a formula whose plugin load outlasts waitFor's default budget",
    async () => {
      vi.doMock("./math.js", async () => {
        await new Promise((resolve) => setTimeout(resolve, SLOWER_THAN_WAIT_FOR_DEFAULT));
        return await vi.importActual<typeof import("./math.js")>("./math.js");
      });
      const started = performance.now();
      const { container } = await mountMath("$$E = mc^2$$");
      const elapsed = performance.now() - started;
      // The delay has been paid, so the rest of the file gets the real module at the real speed.
      vi.doUnmock("./math.js");
      expect(elapsed).toBeGreaterThan(WAIT_FOR_DEFAULT);
      expect(container.querySelector(".katex")).not.toBeNull();
    },
    30_000,
  );
});

describe("the gate that keeps KaTeX out of a document without maths", () => {
  it("asks for maths only when a dollar sign could delimit some", () => {
    expect(mightContainMath("no maths here", "document")).toBe(false);
    expect(mightContainMath("cost: $5", "document")).toBe(true);
    // The chat surface only recognises `$$…$$`, so a lone `$` is not even worth the module load.
    expect(mightContainMath("echo $PATH", "compact")).toBe(false);
    expect(mightContainMath("$$E = mc^2$$", "compact")).toBe(true);
  });

  it("renders a maths-free document without ever marking it as having maths", async () => {
    const { container } = render(<MarkdownContent variant="document" text="# Title\n\nplain prose" />);
    await waitFor(() => expect(container.querySelector("h1")).not.toBeNull());
    expect(container.querySelector("[data-markdown-math]")).toBeNull();
    expect(container.querySelector(".katex")).toBeNull();
  });
});

describe("KaTeX rendering", () => {
  it("renders inline and display maths in a document", async () => {
    const { container } = await mountMath("The identity $e^{i\\pi} + 1 = 0$ and\n\n$$\\int_0^1 x^2 dx$$");
    await waitFor(() => expect(container.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(2));
    // Typeset, not merely wrapped: the visible half carries glyphs, not TeX. (The source survives
    // in the MathML `<annotation>`, which is what a copy-paste of a formula is supposed to yield.)
    expect(container.querySelector(".katex-html")?.textContent).toContain("π");
    expect(container.querySelector(".katex-html")?.textContent).not.toContain("\\pi");
    // MathML alongside the visual HTML, which is what carries the formula to assistive technology.
    expect(container.querySelector(".katex-mathml math")).not.toBeNull();
    expect(container.querySelector('annotation[encoding="application/x-tex"]')?.textContent).toContain("e^{i\\pi}");
  });

  it("draws a malformed formula rather than failing the document", async () => {
    const { container } = await mountMath("before\n\n$\\frac{1}{$\n\nafter");
    // `strict: \"ignore\"` and `throwOnError: false`: the prose around a broken formula survives.
    expect(container.textContent).toContain("before");
    expect(container.textContent).toContain("after");
  });

  /**
   * The security assertion. `\href` is KaTeX's own route from author text to an `<a href>`, and
   * `trust: false` is the switch that closes it - without it a formula would be the one place in
   * this renderer where author-controlled markup reaches the DOM.
   */
  it("emits no anchor or image, whatever the formula asks for", async () => {
    const { container } = await mountMath(
      "$\\href{javascript:alert(1)}{click me}$ and $\\includegraphics{https://tracker.test/p.png}$",
    );
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("does not read a chat turn's shell variables and prices as maths", async () => {
    const { container } = render(
      <MarkdownContent variant="compact" text="Set $PATH first, then it is $5 and $10 for the pair." />,
    );
    await waitFor(() => expect(container.querySelector("p")).not.toBeNull());
    expect(container.querySelector(".katex")).toBeNull();
    expect(container.textContent).toContain("$PATH");
    expect(container.textContent).toContain("$5 and $10");
  });

  it("still renders double-dollar maths in a chat turn", async () => {
    const { container } = await mountMath("$$E = mc^2$$", "compact");
    await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
  });
});
