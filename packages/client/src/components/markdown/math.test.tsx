import { describe, expect, it } from "vitest";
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

async function mountMath(text: string, variant: "compact" | "document" = "document") {
  const view = render(<MarkdownContent variant={variant} text={text} />);
  // The plugins arrive through a dynamic import, so the first paint has no maths in it by design.
  await waitFor(() => expect(view.container.querySelector("[data-markdown-math]")).not.toBeNull());
  return view;
}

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
