import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MarkdownDocument, canPreviewMarkdown, markdownFileName, registerMarkdownEditor } from "./markdownPane.js";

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
  it("renders the document and offers the source view", () => {
    const onShowSource = vi.fn();
    const { container } = render(
      <MarkdownDocument name="notes.md" text={"# Sidecar\n\nsome `code`"} onShowSource={onShowSource} />,
    );
    expect(container.querySelector("h1")?.textContent).toBe("Sidecar");
    expect(container.querySelector("code")?.textContent).toBe("code");
    expect(screen.getByText("Rendered")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(onShowSource).toHaveBeenCalledTimes(1);
  });

  /**
   * A document is not a chat turn: its author wrote CommonMark and meant its paragraph reflow, so
   * the soft-break plugin the transcript needs must not be applied here.
   */
  it("uses the document variant, so wrapped lines reflow instead of breaking", () => {
    const { container } = render(<MarkdownDocument name="a.md" text={"one\ntwo"} onShowSource={() => {}} />);
    expect(container.querySelector("[data-markdown=document]")).not.toBeNull();
    expect(container.querySelectorAll("br")).toHaveLength(0);
  });
});
