import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  MARKDOWN_REPAINT_MS,
  MarkdownDocument,
  canOpenMarkdownToTheSide,
  canPreviewMarkdown,
  createRepaintCoalescer,
  markdownFileName,
  registerMarkdownEditor,
} from "./markdownPane.js";
import { resetEditorLayoutPolicy, setEditorLayoutEnforced } from "./layoutPolicy.js";

/**
 * The parts of the `.md` editor that can be tested without a workbench: the routing rule, the tab
 * label, and the pane body with its toggle. The registration itself is exercised end to end in
 * `e2e/workbench.spec.ts`, which is the only place a real editor resolver exists.
 */

describe("markdown preview routing", () => {
  it("claims .md on the schemes the workbench actually serves files from", () => {
    expect(canPreviewMarkdown({ scheme: "cadre", path: "/c/work/NOTES.md" })).toBe(true);
    expect(canPreviewMarkdown({ scheme: "file", path: "/tmp/readme.md" })).toBe(true);
  });

  /**
   * An untitled buffer is somewhere to type, so it must keep opening as text - and a session tab
   * is not a file at all. Both would be claimed by the glob alone, which is why the registration
   * also carries `canSupportResource`.
   */
  it("claims nothing else", () => {
    expect(canPreviewMarkdown({ scheme: "untitled", path: "/Untitled-1.md" })).toBe(false);
    expect(canPreviewMarkdown({ scheme: "cadre-session", path: "/chat/s-1" })).toBe(false);
    expect(canPreviewMarkdown({ scheme: "cadre", path: "/c/work/main.ts" })).toBe(false);
    expect(canPreviewMarkdown({ scheme: "cadre", path: "/c/work/mdfile" })).toBe(false);
  });

  it("labels the tab with the basename, as a text editor would", () => {
    expect(markdownFileName({ path: "/c/work/docs/DESIGN.md" })).toBe("DESIGN.md");
    expect(markdownFileName({ path: "notes.md" })).toBe("notes.md");
  });

  /** Without a workbench the registration must stay inert rather than pull in the service graph. */
  it("is inert with no workbench started", async () => {
    const handle = await registerMarkdownEditor();
    expect(typeof handle.dispose).toBe("function");
    handle.dispose();
  });
});

describe("markdown pane body", () => {
  it("renders the document and offers all three view modes", () => {
    const onSetMode = vi.fn();
    const { container } = render(
      <MarkdownDocument
        name="notes.md"
        text={"# Sidecar\n\nsome `code`"}
        mode="preview"
        onSetMode={onSetMode}
      />,
    );
    expect(container.querySelector("h1")?.textContent).toBe("Sidecar");
    expect(container.querySelector("code")?.textContent).toBe("code");
    // The mode the pane is in is the one marked current, and it is a *button*, not a label: a
    // reader in side-by-side has to be able to get back to a single pane from either half.
    expect(container.querySelector("[data-markdown-mode-button=preview]")?.getAttribute("aria-current")).toBe(
      "true",
    );
    // Both states follow the theme's control radius, as every other control does.
    for (const button of container.querySelectorAll("[data-markdown-mode-button]")) {
      expect(button.className.split(/\s+/)).toContain("rounded-md");
    }

    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    fireEvent.click(screen.getByRole("button", { name: "Side by side" }));
    expect(onSetMode.mock.calls.map(([mode]) => mode)).toEqual(["source", "sideBySide"]);
  });

  /** The switch has to say which composition is on screen, or two of the three look identical. */
  it("marks the current mode and only the current mode", () => {
    const { container } = render(
      <MarkdownDocument name="a.md" text="x" mode="sideBySide" onSetMode={() => {}} />,
    );
    expect(container.querySelector("[data-markdown-pane]")?.getAttribute("data-markdown-mode")).toBe(
      "sideBySide",
    );
    expect(container.querySelectorAll("[aria-current=true]")).toHaveLength(1);
    expect(
      container.querySelector("[data-markdown-mode-button=sideBySide]")?.getAttribute("aria-current"),
    ).toBe("true");
  });

  /**
   * The control has to go when the column it asks for cannot exist.
   *
   * Buddy mode allows at most two editor groups and moves every non-session editor into the right
   * one, so a preview opened beside its source is dragged straight back and the reader sees a column
   * flash and vanish. That was the reported glitch. A control that is not offered is honest; one
   * that visibly fails is not.
   */
  it("withholds side by side when the layout has no column to give", () => {
    const { container } = render(
      <MarkdownDocument
        name="a.md"
        text="x"
        mode="preview"
        onSetMode={() => {}}
        sideBySideAvailable={false}
      />,
    );
    expect(container.querySelector("[data-markdown-mode-button=sideBySide]")).toBeNull();
    // The other two are unaffected: source and preview each need one group, which buddy mode has.
    expect(container.querySelector("[data-markdown-mode-button=source]")).not.toBeNull();
    expect(container.querySelector("[data-markdown-mode-button=preview]")).not.toBeNull();
  });

  /**
   * …but never from a pair that is *already* split.
   *
   * Switching layout mode while a preview sits beside its source would otherwise strip the only
   * control marked `aria-current`, leaving a pane whose stated mode has no button - and no way back
   * to a single view from the half you are looking at.
   */
  it("keeps side by side visible while it is the current mode", () => {
    const { container } = render(
      <MarkdownDocument
        name="a.md"
        text="x"
        mode="sideBySide"
        onSetMode={() => {}}
        sideBySideAvailable={false}
      />,
    );
    expect(
      container.querySelector("[data-markdown-mode-button=sideBySide]")?.getAttribute("aria-current"),
    ).toBe("true");
    expect(container.querySelectorAll("[aria-current=true]")).toHaveLength(1);
  });

  /**
   * The one focus indicator, here too.
   *
   * This switch was the last control still on `focus:ring-2 focus:ring-ring`. Tailwind's ring is a
   * `box-shadow`, which does not survive forced-colors mode, and `ring-ring` paints `--ring`
   * whatever it is - whereas `FOCUS_RING_ALWAYS` draws an `outline` and reads `--ring-style`, the
   * verdict `theme/contrast.ts` reaches when no palette colour can be shown to be visible.
   */
  it("draws its focus indicator as the app's measured outline, not a box-shadow ring", () => {
    const { container } = render(
      <MarkdownDocument name="a.md" text="x" mode="preview" onSetMode={() => {}} />,
    );
    // The inactive buttons are the ones that carry it; the current mode is not a focus target worth
    // ringing differently, but it must not regress to a shadow either.
    const source = container.querySelector("[data-markdown-mode-button=source]")!;
    expect(source.className).toContain("outline:2px_var(--ring-style,solid)_var(--ring,currentColor)");
    for (const button of container.querySelectorAll("[data-markdown-mode-button]")) {
      expect(button.className).not.toMatch(/(^|\s|:)ring-/);
    }
  });

  /**
   * A document is not a chat turn: its author wrote CommonMark and meant its paragraph reflow, so
   * the soft-break plugin the transcript needs must not be applied here.
   */
  it("uses the document variant, so wrapped lines reflow instead of breaking", () => {
    const { container } = render(
      <MarkdownDocument name="a.md" text={"one\ntwo"} mode="preview" onSetMode={() => {}} />,
    );
    expect(container.querySelector("[data-markdown=document]")).not.toBeNull();
    expect(container.querySelectorAll("br")).toHaveLength(0);
  });

  /** The sync measures inside this element; without it the pane has no scroll container to bind. */
  it("names the scroll container the sync binds to", () => {
    const { container } = render(
      <MarkdownDocument name="a.md" text="# x" mode="preview" onSetMode={() => {}} />,
    );
    const scroller = container.querySelector("[data-markdown-scroll]");
    expect(scroller).not.toBeNull();
    expect(scroller?.querySelector("[data-markdown=document]")).not.toBeNull();
  });
});

/**
 * What the preview pane does with a burst of edits.
 *
 * A repaint is a full remark parse plus a reconcile of the whole document - 16 ms at 5,000
 * characters, 109 ms at the 52,000 of this repo's own DESIGN.md - and `onDidChangeContent` fires
 * per keystroke. The coalescer is what turns a burst into one repaint; the scroll map's
 * invalidation deliberately does **not** go through it, which the pane's listener expresses and
 * this file cannot, so these cover the coalescer's own contract.
 */
describe("markdown repaint coalescing", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("collapses a burst of edits into one repaint", () => {
    const repaint = vi.fn();
    const coalescer = createRepaintCoalescer(repaint);

    for (let i = 0; i < 40; i += 1) coalescer.schedule();
    expect(repaint).not.toHaveBeenCalled();

    vi.advanceTimersByTime(MARKDOWN_REPAINT_MS);
    expect(repaint).toHaveBeenCalledTimes(1);
  });

  /**
   * Trailing, not resetting. A reset debounce paints *nothing* while somebody types steadily,
   * which is the case a live preview exists for; this keeps refreshing once per window.
   */
  it("keeps repainting once per window while edits keep arriving", () => {
    const repaint = vi.fn();
    const coalescer = createRepaintCoalescer(repaint);

    for (let window = 0; window < 3; window += 1) {
      coalescer.schedule();
      vi.advanceTimersByTime(MARKDOWN_REPAINT_MS / 2);
      coalescer.schedule();
      vi.advanceTimersByTime(MARKDOWN_REPAINT_MS / 2);
    }

    expect(repaint).toHaveBeenCalledTimes(3);
  });

  it("does not repaint at all when nothing was scheduled", () => {
    const repaint = vi.fn();
    createRepaintCoalescer(repaint);
    vi.advanceTimersByTime(MARKDOWN_REPAINT_MS * 10);
    expect(repaint).not.toHaveBeenCalled();
  });

  /** A pane being retargeted or torn down must not paint the document it is letting go. */
  it("drops a pending repaint when cancelled", () => {
    const repaint = vi.fn();
    const coalescer = createRepaintCoalescer(repaint);
    coalescer.schedule();
    coalescer.cancel();
    vi.advanceTimersByTime(MARKDOWN_REPAINT_MS * 10);
    expect(repaint).not.toHaveBeenCalled();

    // ...and stays usable afterwards, which is what a reused pane needs.
    coalescer.schedule();
    vi.advanceTimersByTime(MARKDOWN_REPAINT_MS);
    expect(repaint).toHaveBeenCalledTimes(1);
  });
});

/**
 * Who gets to ask for a second column.
 *
 * The pane deliberately asks `layoutPolicy` rather than the store: it needs to know whether the
 * layout is its to arrange, not which mode happens to be on. Anything else that starts arranging
 * groups itself gets the same answer for free.
 */
describe("markdown side-by-side availability", () => {
  afterEach(() => { resetEditorLayoutPolicy(); });

  it("is available while nobody else is arranging the groups", () => {
    expect(canOpenMarkdownToTheSide()).toBe(true);
  });

  it("is withdrawn while a layout mode enforces its own group count", () => {
    setEditorLayoutEnforced(true);
    expect(canOpenMarkdownToTheSide()).toBe(false);
  });

  /** The setting is live, so leaving buddy mode has to hand the column back. */
  it("comes back when enforcement stops", () => {
    setEditorLayoutEnforced(true);
    setEditorLayoutEnforced(false);
    expect(canOpenMarkdownToTheSide()).toBe(true);
  });
});
