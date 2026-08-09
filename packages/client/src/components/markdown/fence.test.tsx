import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { MarkdownContent } from "./Markdown.js";
import { tokenizeFence } from "./tokenize.js";

/**
 * How a fence behaves while its colours are still arriving.
 *
 * `tokenizeFence` is mocked here **on purpose and only here**: the real one answers `null` in
 * jsdom (no workbench, so no language service), which is the right degradation but makes every
 * ordering question below unobservable. What the real one produces is tested against the real
 * tokenizer in `tokenize.test.ts`; what the component does with a slow answer is tested here.
 */

vi.mock("./tokenize.js", () => ({ tokenizeFence: vi.fn() }));

const mocked = vi.mocked(tokenizeFence);

/** A tokenization that has not answered yet, plus the handle to answer it. */
function pending() {
  let settle!: (html: string | null) => void;
  const promise = new Promise<string | null>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

const tokensFor = (text: string) => `<div class="monaco-tokenized-source"><span class="mtk22">${text}</span></div>`;

function fence(code: string, language = "ts"): string {
  return ["```" + language, code, "```"].join("\n");
}

beforeEach(() => {
  mocked.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fenced code highlighting", () => {
  it("paints plain source first and repaints when the grammar answers", async () => {
    const first = pending();
    mocked.mockReturnValue(first.promise);

    const { container } = render(<MarkdownContent variant="document" text={fence("const x = 1;")} />);

    // Before anything resolves, the code is already readable. Highlighting is decoration and must
    // never be something a reader waits on.
    expect(container.querySelector("[data-markdown-fence]")?.getAttribute("data-markdown-fence")).toBe("plain");
    expect(container.querySelector("pre")?.textContent).toContain("const x = 1;");

    await act(async () => {
      first.settle(tokensFor("const x = 1;"));
    });

    const pre = container.querySelector("pre")!;
    expect(pre.getAttribute("data-markdown-fence")).toBe("tokenized");
    expect(pre.querySelector("span.mtk22")?.textContent).toBe("const x = 1;");
  });

  it("passes the fence's language and its content, with the trailing newline dropped", async () => {
    mocked.mockResolvedValue(null);
    render(<MarkdownContent variant="document" text={fence("a\nb", "python")} />);
    await act(async () => {});
    // A trailing newline would tokenize as a final empty line and make the highlighted block one
    // row taller than the plain one it replaces.
    expect(mocked).toHaveBeenCalledWith("a\nb", "python");
  });

  it("leaves a fence with no language alone", async () => {
    mocked.mockResolvedValue(null);
    const { container } = render(<MarkdownContent variant="document" text={"```\nplain\n```"} />);
    await act(async () => {});
    expect(mocked).toHaveBeenCalledWith("plain", "");
    expect(container.querySelector("[data-markdown-fence]")?.getAttribute("data-markdown-fence")).toBe("plain");
  });

  /**
   * The defect this exists to exclude. Tokenization is async and a `.md` pane repaints on every
   * keystroke, so a result for the *previous* text can land after the edit - and painting it would
   * show the reader code that is no longer in their file.
   */
  it("discards a tokenization that lands after the content changed", async () => {
    const stale = pending();
    const fresh = pending();
    mocked.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);

    const { container, rerender } = render(<MarkdownContent variant="document" text={fence("const before = 1;")} />);
    rerender(<MarkdownContent variant="document" text={fence("const after = 2;")} />);

    await act(async () => {
      stale.settle(tokensFor("const before = 1;"));
    });

    // The old tokenization resolved last and lost: the block still shows the current text.
    expect(container.querySelector("pre")?.textContent).toContain("const after = 2;");
    expect(container.querySelector("pre")?.textContent).not.toContain("const before = 1;");
    expect(container.querySelector("[data-markdown-fence]")?.getAttribute("data-markdown-fence")).toBe("plain");

    await act(async () => {
      fresh.settle(tokensFor("const after = 2;"));
    });
    expect(container.querySelector("[data-markdown-fence]")?.getAttribute("data-markdown-fence")).toBe("tokenized");
    expect(container.querySelector("pre")?.textContent).toBe("const after = 2;");
  });

  it("keeps the plain block when the tokenizer declines", async () => {
    mocked.mockResolvedValue(null);
    const { container } = render(<MarkdownContent variant="document" text={fence("const x = 1;")} />);
    await act(async () => {});
    const pre = container.querySelector("pre")!;
    expect(pre.getAttribute("data-markdown-fence")).toBe("plain");
    expect(pre.querySelector("code")?.textContent).toBe("const x = 1;\n");
  });

  /**
   * Belt and braces over `isTokenizerOutput`: even a caller that hands this component markup has
   * only handed it markup for a block whose content the reader can already read as text. The real
   * refusal happens one layer down, and is tested there.
   */
  it("renders the tokenizer's escaped output as text, not as elements", async () => {
    mocked.mockResolvedValue(
      '<div class="monaco-tokenized-source"><span class="mtk1">&lt;img src=x onerror=alert(1)&gt;</span></div>',
    );
    const { container } = render(
      <MarkdownContent variant="document" text={fence("<img src=x onerror=alert(1)>", "html")} />,
    );
    await act(async () => {});
    expect(container.querySelector("pre img")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe("<img src=x onerror=alert(1)>");
  });

  it("tokenizes a chat turn's fences too, so one language looks the same on both surfaces", async () => {
    mocked.mockResolvedValue(tokensFor("const x = 1;"));
    const { container } = render(<MarkdownContent variant="compact" text={fence("const x = 1;")} />);
    await act(async () => {});
    expect(container.querySelector("[data-markdown-fence]")?.getAttribute("data-markdown-fence")).toBe("tokenized");
  });
});
