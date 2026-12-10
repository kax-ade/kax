import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { changeLocale } from "../../i18n/index.js";
import { diffLines } from "../../diff/lineDiff.js";
import { parseUnifiedDiff, type DiffHunk } from "../../diff/fileEdits.js";
import { buildRows, DiffBlock } from "./DiffBlock.js";

const hunk = (oldText: string, newText: string): DiffHunk => ({ lines: diffLines(oldText, newText), positioned: true });
const range = (n: number, tag = "l") => Array.from({ length: n }, (_, i) => `${tag}${i + 1}`).join("\n");

describe("DiffBlock", () => {
  it("folds long unchanged runs behind a row that expands them", () => {
    const view = render(<DiffBlock path="a.ts" edits={[{ hunks: [hunk(range(30), range(30).replace("l15", "L15"))] }]} />);
    const fold = () => view.container.querySelectorAll("[data-diff-fold]");
    expect(fold().length).toBe(2);
    expect(fold()[0]!.textContent).toBe("11 unmodified lines");
    expect(view.container.querySelectorAll("[data-diff-line]").length).toBe(8);
    fireEvent.click(fold()[0]!);
    expect(view.container.querySelectorAll("[data-diff-line]").length).toBe(19);
  });

  it("keeps old and new file positions separate when a hunk shifts lines", () => {
    const view = render(<DiffBlock path="a.ts" edits={[{ hunks: parseUnifiedDiff("@@ -40,2 +42,2 @@\n-a\n+b\n c\n") }]} />);
    const rows = [...view.container.querySelectorAll("[data-diff-line]")].map((r) => [
      r.getAttribute("data-diff-line"),
      r.querySelector("[data-diff-old-line]")?.textContent,
      r.querySelector("[data-diff-new-line]")?.textContent,
    ]);
    expect(rows).toEqual([["del", "40", ""], ["add", "", "42"], ["context", "41", "43"]]);
  });

  it("counts the file's own lines between two positioned hunks, and separates edits", () => {
    const hunks = parseUnifiedDiff("@@ -1,1 +1,1 @@\n-a\n+b\n@@ -20,1 +20,1 @@\n-c\n+d\n");
    const { rows } = buildRows([{ hunks }, { hunks: [hunk("x", "y")] }], 3);
    expect(rows.map((r) => r.type)).toEqual(["line", "line", "gap", "line", "line", "break", "line", "line"]);
    expect(rows[2]).toEqual({ type: "gap", count: 18 });
  });

  it("caps the rows it mounts and shows the rest on request", () => {
    const view = render(<DiffBlock path="a.ts" maxRows={10} edits={[{ hunks: [hunk("", range(25))] }]} />);
    expect(view.container.querySelectorAll("[data-diff-line]").length).toBe(10);
    const more = view.container.querySelector("[data-diff-more]")!;
    expect(more.textContent).toBe("Show 15 more lines");
    fireEvent.click(more);
    expect(view.container.querySelectorAll("[data-diff-line]").length).toBe(20);
  });

  it("renders in Chinese", async () => {
    await changeLocale("zh-CN");
    try {
      const view = render(<DiffBlock path="a.ts" edits={[{ hunks: [hunk(range(30), range(30).replace("l15", "L15"))] }]} />);
      expect(view.container.querySelector("[data-diff-fold]")!.textContent).toBe("11 行未修改");
    } finally {
      await changeLocale("en");
    }
  });

  it("omits the empty line-number gutter on unpositioned edits and uses popover surface in preview mode", () => {
    const unpositioned: DiffHunk = {
      lines: [
        { kind: "context", text: "const a = 1;" },
        { kind: "add", text: "const b = 2;" },
      ],
      positioned: false,
    };
    const previewUnpositioned = render(<DiffBlock path="a.ts" edits={[{ hunks: [unpositioned] }]} preview />);
    expect(previewUnpositioned.container.querySelector("[data-diff-old-line]")).toBeNull();
    expect(previewUnpositioned.container.querySelector("[data-diff-new-line]")).toBeNull();

    const previewPositioned = render(<DiffBlock path="a.ts" edits={[{ hunks: [hunk("a\nb", "a\nc")] }]} preview />);
    const stickyGutter = previewPositioned.container.querySelector('[data-diff-line="add"] > span.sticky')!;
    expect(stickyGutter.className).toContain("bg-popover");
    expect(stickyGutter.className).not.toContain("bg-background");
    expect(stickyGutter.querySelector(".grid")!.className).toContain("h-full");
  });
});
