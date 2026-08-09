import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { MarkdownContent } from "./Markdown.js";
import { sourceLineProps } from "./lineMap.js";

/**
 * The stamp, through the **real** renderer rather than through the plugin alone.
 *
 * That matters more than it looks. The attributes are produced by a remark plugin, carried by
 * `mdast-util-to-hast`, converted to props by `react-markdown` and then re-emitted by a component
 * map that deliberately does not spread its props - four hand-offs, three of which have already
 * been wrong once. A test against the plugin's output tree would have passed while the rendered
 * document carried no `data-line` at all.
 */

function stamps(html: HTMLElement): Array<[string, string]> {
  return [...html.querySelectorAll<HTMLElement>(".code-line")].map((element) => [
    element.tagName,
    element.getAttribute("data-line") ?? "",
  ]);
}

describe("source line stamping", () => {
  it("marks the narrow set of blocks with a 0-based line", () => {
    const { container } = render(
      <MarkdownContent
        variant="document"
        text={"# Title\n\nfirst\n\n> quoted\n\n---\n\n| a |\n| - |\n| 1 |\n"}
      />,
    );
    expect(stamps(container)).toEqual([
      ["H1", "0"],
      ["P", "2"],
      ["BLOCKQUOTE", "4"],
      // The paragraph inside the blockquote shares its line; both are stamped, exactly as VS Code
      // does, and `scrollSync.ts` is what stops the coincident boxes breaking the search.
      ["P", "4"],
      ["HR", "6"],
      ["TABLE", "8"],
    ]);
  });

  /** Containers, whose box coincides with their first child's. Stamping them breaks the search. */
  it("leaves list containers unstamped and stamps the items", () => {
    const { container } = render(<MarkdownContent variant="document" text={"- a\n- b\n\n1. c\n"} />);
    expect(container.querySelector("ul")?.className).not.toContain("code-line");
    expect(container.querySelector("ol")?.className).not.toContain("code-line");
    expect(stamps(container)).toEqual([
      ["LI", "0"],
      ["LI", "1"],
      ["LI", "3"],
    ]);
  });

  /**
   * A fence is the one entry that spans a *range*, and the attributes land on the inner `<code>`
   * (measured; the design spec claimed the `<pre>`). `data-end-line` is the closing fence, from the
   * AST - counting newlines in the rendered text gives one line less and drifts every fence.
   */
  it("gives a fence its end line, on the code element inside the pre", () => {
    const { container } = render(
      <MarkdownContent variant="document" text={"para\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n"} />,
    );
    const code = container.querySelector<HTMLElement>("pre .code-line");
    expect(code?.tagName).toBe("CODE");
    expect(code?.getAttribute("data-line")).toBe("2");
    expect(code?.getAttribute("data-end-line")).toBe("5");
    expect(container.querySelector("pre")?.className).not.toContain("code-line");
  });

  /**
   * `hProperties` *replaces* the className `mdast-util-to-hast` put there, so stamping a fence
   * without re-adding `language-*` silently un-highlights every fenced block. The renderer keeps
   * that information in props rather than in the DOM, so this asserts through the tokenizer's own
   * marker attribute.
   */
  it("does not cost the fence its language", () => {
    const { container } = render(<MarkdownContent variant="document" text={"```python\nx = 1\n```\n"} />);
    expect(container.querySelector("pre")?.getAttribute("data-markdown-fence-language")).toBe("python");
  });

  /** A raw HTML block is replaced by a paragraph before stamping; it must keep its position. */
  it("keeps a raw HTML block as an anchor", () => {
    const { container } = render(
      <MarkdownContent variant="document" text={"intro\n\n<aside>raw</aside>\n"} />,
    );
    expect(stamps(container)).toEqual([
      ["P", "0"],
      ["P", "2"],
    ]);
    expect(container.textContent).toContain("<aside>raw</aside>");
  });

  /** A transcript has no source editor to sync with, so it pays none of this. */
  it("stamps nothing on the chat surface", () => {
    const { container } = render(<MarkdownContent variant="compact" text={"# Title\n\nbody\n"} />);
    expect(stamps(container)).toEqual([]);
  });
});

describe("sourceLineProps", () => {
  /** This renderer draws model output; a stamp that is not a number must not reach the DOM. */
  it("drops anything that is not a usable line number", () => {
    expect(sourceLineProps({ "data-line": "nope" })).toEqual({});
    expect(sourceLineProps({ "data-line": -1 })).toEqual({});
    expect(sourceLineProps({})).toEqual({});
    expect(sourceLineProps(undefined)).toEqual({});
  });

  it("keeps the end line only when there is one", () => {
    expect(sourceLineProps({ "data-line": "4" })).toEqual({ className: "code-line", "data-line": 4 });
    expect(sourceLineProps({ "data-line": 4, "data-end-line": 9 })).toEqual({
      className: "code-line",
      "data-line": 4,
      "data-end-line": 9,
    });
  });

  /** Extracted, never spread: a plugin cannot become a channel for arbitrary DOM attributes. */
  it("copies nothing else, however it arrives", () => {
    expect(sourceLineProps({ "data-line": 1, onClick: "alert(1)", srcSet: "x" })).toEqual({
      className: "code-line",
      "data-line": 1,
    });
  });
});
