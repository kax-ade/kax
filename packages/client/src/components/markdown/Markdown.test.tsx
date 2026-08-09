import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { MarkdownContent } from "./Markdown.js";
import { PlatformProvider } from "../../platform/context.js";
import type { Platform } from "../../platform/types.js";

/**
 * What the renderer must and must not do with model output.
 *
 * The interesting half of this file is the "must not": it draws text an agent chose, so the
 * absence of a `<script>` element and the absence of a navigation are the assertions that matter.
 */

function stubPlatform(openExternal: (url: string) => void): Platform {
  return {
    kind: "web",
    hasLocalDaemon: false,
    localDaemon: null,
    getAppVersion: async () => "0.0.0",
    themeReader: () => null,
    exportTheme: async () => {},
    openExternal,
  };
}

function mount(text: string, options: { variant?: "compact" | "document"; openExternal?: (url: string) => void } = {}) {
  return render(
    <PlatformProvider value={stubPlatform(options.openExternal ?? (() => {}))}>
      <MarkdownContent text={text} variant={options.variant ?? "compact"} />
    </PlatformProvider>,
  );
}

describe("markdown rendering", () => {
  it("renders headings, lists, inline code and fenced blocks as elements, not as literal syntax", () => {
    const { container } = mount(
      ["# Title", "", "Run `forward.ts` first.", "", "- one", "- two", "", "```ts", "const x = 1;", "```"].join("\n"),
    );
    expect(container.querySelector("h1")?.textContent).toBe("Title");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    // The defect this feature exists to fix: backticks on screen.
    expect(container.querySelector("code")?.textContent).toBe("forward.ts");
    expect(container.textContent).not.toContain("`forward.ts`");
    expect(container.querySelector("pre code")?.textContent).toContain("const x = 1;");
    expect(container.textContent).not.toContain("```");
  });

  it("renders a GFM table", () => {
    const { container } = mount(["| a | b |", "| - | - |", "| 1 | 2 |"].join("\n"));
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelectorAll("th")).toHaveLength(2);
    expect(container.querySelectorAll("td")).toHaveLength(2);
  });

  /**
   * The security assertion. `rehype-raw` is not installed and must never be: this is model output,
   * and enabling HTML would make every transcript an injection surface.
   */
  it("never turns raw HTML into markup - it shows it as text", () => {
    const { container } = mount('<script>alert(1)</script>\n\n<img src=x onerror="alert(2)">\n\nafter');
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    // Visible, not swallowed: a reply the renderer refuses to draw must not look like a shorter
    // reply. `textContent` unescapes, so this is the literal source showing through.
    expect(container.textContent).toContain("<script>alert(1)</script>");
    expect(container.textContent).toContain("onerror=");
    expect(container.textContent).toContain("after");
  });

  it("shows an inline HTML tag inside a paragraph as text without dropping the words around it", () => {
    const { container } = mount("before <b>bold</b> after");
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("before <b>bold</b> after");
  });

  it("describes an image instead of fetching one", () => {
    const { container } = mount("![a diagram](https://example.test/pixel.png)");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-markdown-image]")?.textContent).toBe("[image: a diagram]");
  });
});

describe("markdown links", () => {
  it("opens externally instead of navigating the webview", () => {
    const openExternal = vi.fn();
    const { container } = mount("[relay](https://relay.test/docs)", { openExternal });
    const link = container.querySelector<HTMLAnchorElement>("a[data-markdown-link=external]")!;
    expect(link.getAttribute("href")).toBe("https://relay.test/docs");

    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, event);
    // The whole point: the default action - replacing this document with a web page - is cancelled.
    expect(event.defaultPrevented).toBe(true);
    expect(openExternal).toHaveBeenCalledWith("https://relay.test/docs");
  });

  it("cancels a middle-click too, which is a different event from a click", () => {
    const openExternal = vi.fn();
    const { container } = mount("[relay](https://relay.test/)", { openExternal });
    const link = container.querySelector<HTMLAnchorElement>("a")!;
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    fireEvent(link, event);
    expect(event.defaultPrevented).toBe(true);
  });

  /**
   * The one route to an href that no handler observes: dragging the anchor and dropping it back on
   * the window, which Chromium reads as a navigation and which fires neither click nor auxclick.
   */
  it("is not draggable, so it cannot be dropped onto the window as a navigation", () => {
    const { container } = mount("[relay](https://relay.test/)");
    expect(container.querySelector("a")!.getAttribute("draggable")).toBe("false");
  });

  it("puts no href in the DOM for a target it cannot open", () => {
    const openExternal = vi.fn();
    for (const source of ["[x](javascript:alert(1))", "[x](./notes.md)", "[x](#anchor)"]) {
      const { container } = mount(source, { openExternal });
      expect(container.querySelector("a")).toBeNull();
      expect(container.querySelector("[data-markdown-link=inert]")?.textContent).toBe("x");
    }
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe("markdown line handling", () => {
  /**
   * Agents emit bare newline-separated lists constantly ("Changed:\n a.ts\n b.ts"). CommonMark
   * reflows those into one line; the transcript rendered them correctly for as long as it was
   * plain `whitespace-pre-wrap`, so the chat variant keeps that behaviour with hard breaks.
   */
  it("keeps a chat turn's single newlines as breaks", () => {
    const { container } = mount("Changed:\npackages/a.ts\npackages/b.ts");
    expect(container.querySelectorAll("br")).toHaveLength(2);
    expect(container.querySelectorAll("p")).toHaveLength(1);
  });

  it("lets a document reflow the way its author meant", () => {
    const { container } = mount("one\ntwo", { variant: "document" });
    expect(container.querySelectorAll("br")).toHaveLength(0);
  });

  it("inserts no breaks inside a fenced block", () => {
    const { container } = mount("```\na\nb\n```");
    expect(container.querySelectorAll("br")).toHaveLength(0);
    expect(container.querySelector("pre")?.textContent).toBe("a\nb\n");
  });

  /** The bubble sets `whitespace-pre-wrap`; under it the newlines *between* blocks would paint. */
  it("resets whitespace handling so block spacing is not doubled by the bubble", () => {
    const { container } = mount("# a\n\ntext");
    expect(container.querySelector("[data-markdown]")?.className).toContain("whitespace-normal");
  });
});

/**
 * `cn()` is `twMerge`, which *drops* classes it decides conflict. Two of the rules here would be
 * silently lost that way and neither failure is visible in jsdom, where no CSS is applied: the
 * `[&>code]:*` overrides that stop a fenced block's `<code>` from also painting the inline chip,
 * and the surface fill that is the only thing separating a code block from what is behind it.
 */
describe("markdown class composition", () => {
  it("keeps the pre overrides and the code surface that twMerge could have collapsed", () => {
    const fence = ["```", "x", "```"].join("\n");
    const { container } = mount(fence);
    const pre = container.querySelector("pre")!;
    for (const rule of ["p-2", "[&>code]:p-0", "[&>code]:bg-transparent", "[&>code]:border-0", "bg-background"]) {
      expect(pre.className, `pre lost ${rule}`).toContain(rule);
    }
    // The document variant sits on `background`, so its code has to be on the other surface.
    const doc = mount(fence, { variant: "document" });
    expect(doc.container.querySelector("pre")!.className).toContain("bg-muted");
  });
});

/**
 * The two local remark plugins rewrite the tree in place, so the shapes worth checking are the
 * ones where an `html` node sits somewhere a bare `text` node would be invalid mdast - a table
 * cell, a list item, a footnote definition - and where a rewritten node could be lost entirely.
 */
describe("markdown plugin edge cases", () => {
  it("keeps a table intact when a cell contains HTML", () => {
    const { container } = mount(["| a | b |", "| - | - |", "| <i>x</i> | 2 |"].join("\n"));
    expect(container.querySelector("i")).toBeNull();
    expect(container.querySelectorAll("td")).toHaveLength(2);
    expect(container.querySelector("td")?.textContent).toBe("<i>x</i>");
  });

  it("keeps a list item that is nothing but HTML", () => {
    const { container } = mount("- <hr>\n- second");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("li")?.textContent).toBe("<hr>");
    // The tag became text, so no rule was drawn from it.
    expect(container.querySelector("li hr")).toBeNull();
  });

  it("keeps a footnote definition's HTML as text", () => {
    const { container } = mount("see[^1]\n\n[^1]: <b>note</b>");
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<b>note</b>");
  });

  it("does not leave a trailing break at the end of a paragraph", () => {
    const { container } = mount("one\ntwo\n");
    expect(container.querySelectorAll("br")).toHaveLength(1);
  });

  it("survives an empty document and a whitespace-only one", () => {
    expect(mount("").container.querySelector("[data-markdown]")).not.toBeNull();
    expect(mount("   \n  ").container.querySelector("[data-markdown]")).not.toBeNull();
  });
});
