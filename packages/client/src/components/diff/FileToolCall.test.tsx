import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { TranscriptToolCall } from "../transcript/ToolCall.js";
import { describeTool, summarizeRun } from "../transcript/tool-kind.js";
import { formatRunSummary } from "../transcript/runSummary.js";
import { t } from "../../i18n/index.js";

const changes = [
  { path: "/repo/src/old.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old\n+new" },
  { path: "C:\\repo\\src\\new.ts", kind: { type: "add" }, diff: "+created" },
  { path: "/repo/src/gone.ts", kind: { type: "delete" }, diff: "-deleted" },
];

describe("file tool details", () => {
  it("renders one independent row per changed file, with filename-only labels and path tooltips", async () => {
    const user = userEvent.setup();
    const { container } = render(<TranscriptToolCall toolName="fileChange" toolCallId="files" argsText={JSON.stringify({ changes })} result="completed" />);
    const rows = container.querySelectorAll("[data-tool-file-row]");
    expect(rows).toHaveLength(3);
    const edit = within(rows[0] as HTMLElement).getByRole("button", { name: "Edited old.ts" });
    expect(within(rows[1] as HTMLElement).getByRole("button", { name: "Created new.ts" })).toBeDefined();
    expect(within(rows[2] as HTMLElement).getByRole("button", { name: "Deleted gone.ts" })).toBeDefined();
    expect(edit.hasAttribute("aria-label")).toBe(false);
    expect(edit.hasAttribute("title")).toBe(false);
    await user.hover(within(rows[0] as HTMLElement).getByText("old.ts"));
    expect((await screen.findByRole("tooltip")).textContent).toBe("/repo/src/old.ts");
    fireEvent.click(edit);
    expect(container.querySelectorAll("[data-tool-diff]")).toHaveLength(1);
    expect(rows[0]?.querySelectorAll("[data-diff-line]")).toHaveLength(2);
    expect(rows[1]?.querySelector("[data-tool-diff]")).toBeNull();
    expect(container.querySelector("[data-tool-card]")).toBeNull();
    expect(container.querySelector("[data-tool-result]")).toBeNull();
    expect(container.querySelector("[data-tool-input]")).toBeNull();
  });

  it("distinguishes add, edit and delete in patches and run summaries", () => {
    const patch = "*** Begin Patch\n*** Add File: src/new.ts\n+new\n*** Delete File: src/old.ts\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch";
    const summary = summarizeRun([{ toolName: "apply_patch", argsText: JSON.stringify({ input: patch }), result: "ok" }]);
    expect(summary.counts).toEqual({ created: 1, deleted: 1, edited: 1 });
    expect(describeTool("Write", { file_path: "/repo/a.ts" }, undefined, "File created successfully").verb).toBe("created");
    expect(describeTool("Write", { file_path: "/repo/a.ts" }, undefined, "File updated successfully").verb).toBe("edited");
    expect(formatRunSummary(t, summarizeRun([{ toolName: "fileChange", argsText: JSON.stringify({ changes: [changes[1]] }), result: "ok" }]))).toBe("Created 1 file");
  });

  it("unwraps an exec patch into file rows and keeps failure details without an Output card", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch";
    const { container } = render(<TranscriptToolCall toolName="exec" toolCallId="wrapped" argsText={JSON.stringify({ input: `text(await tools.apply_patch(${JSON.stringify(patch)}));` })} result="Patch could not be applied" isError />);
    const row = container.querySelector("[data-tool-file-row]")!;
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: /Edited a.ts/ }));
    expect(row.textContent).toContain("Patch could not be applied");
    expect(container.querySelector("[data-tool-card]")).toBeNull();
  });

  it("keeps the combined failure of an edits-only batch without guessing which file failed", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch";
    const script = `await tools.apply_patch(${JSON.stringify(patch)}); await tools.apply_patch(${JSON.stringify(patch.replace("a.ts", "b.ts"))});`;
    const { container } = render(<TranscriptToolCall toolName="exec" toolCallId="batch" argsText={JSON.stringify(script)} result="One patch was refused" isError />);
    expect(container.querySelectorAll("[data-tool-file-row]")).toHaveLength(2);
    expect(screen.getByRole("alert").textContent).toContain("One patch was refused");
    expect(container.querySelector("[data-tool-card]")).toBeNull();
    expect(container.querySelector('[data-tool-kind="edit"][data-tool-state="ok"]')).toBeNull();
    expect(container.querySelector("[data-diff-counts]")).toBeNull();
    expect(screen.getByRole("button", { name: "Edit a.ts" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Edit b.ts" })).toBeDefined();
  });

  it("uses a Write's replacement patch for the row and group summary even with a generic success message", () => {
    const input = { file_path: "/repo/a.ts", content: "new" };
    const result = { output: "ok", patch: [{ oldStart: 1, newStart: 1, oldLines: 1, lines: ["-old", "+new"] }] };
    const summary = summarizeRun([{ toolName: "Write", argsText: JSON.stringify(input), result }]);
    expect(formatRunSummary(t, summary)).toBe("Edited 1 file");
    render(<TranscriptToolCall toolName="Write" toolCallId="overwrite" argsText={JSON.stringify(input)} result={result} />);
    expect(screen.getByRole("button", { name: "Edited a.ts" })).toBeDefined();
  });
});
