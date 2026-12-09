import { fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { seedSession, seedTranscript, type SeedTranscriptEvent } from "../../scenarios/seed.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "../transcript/Transcript.js";
import { ToolRowExtensionsProvider } from "../transcript/toolRowSlots.js";
import { SUBAGENT_ID_KEY } from "../../store/subagents.js";
import { TOOL_ROW_DIFF, TOOL_ROW_WRITE_DIFF } from "./toolRowDiff.js";

const openReview = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../openReview.js", () => ({ openReview }));

const SESSION = "s-1";

function mount(events: SeedTranscriptEvent[], options: { store?: boolean } = {}) {
  const store = createSessionStore();
  seedSession(store, { sessionId: SESSION, machineId: "m-1", vendor: "claude-code", cwd: "/repo", name: "s", state: "alive", lastSeq: 0 } as unknown as SessionSummary);
  seedTranscript(store, SESSION, events);
  const seeded = store.getState().transcripts.get(SESSION) ?? [];
  const thread = (
    <ToolRowExtensionsProvider extensions={[TOOL_ROW_DIFF, TOOL_ROW_WRITE_DIFF]}>
      <TranscriptRuntimeProvider events={seeded} sessionId={SESSION}>
        <TranscriptThread />
      </TranscriptRuntimeProvider>
    </ToolRowExtensionsProvider>
  );
  if (options.store === false) return render(thread);
  const controller = { attach: vi.fn(), detach: vi.fn() } as unknown as Controller;
  return render(<AppProvider value={{ store, controller }}>{thread}</AppProvider>);
}

const open = (container: HTMLElement, name: string) => {
  for (const group of container.querySelectorAll('[data-tool-run] > button[data-tool-toggle="false"]')) fireEvent.click(group);
  for (const button of container.querySelectorAll('[data-tool-call="' + name + '"] button[data-tool-toggle="false"]')) fireEvent.click(button);
};

const editCall = (patch?: unknown): SeedTranscriptEvent[] => [
  { kind: "user_message", data: { text: "go" } },
  { kind: "tool_call", data: { toolCallId: "e1", name: "Edit", input: { file_path: "/repo/src/a.ts", old_string: "let a = 1;", new_string: "let a = 2;" } } },
  { kind: "tool_result", data: { toolCallId: "e1", output: "ok", isError: false, ...(patch ? { patch } : {}) } },
];

beforeEach(() => openReview.mockClear());

describe("the tool row's diffs", () => {
  it("draws an inline diff in place of the Edit's raw input", () => {
    const { container } = mount(editCall());
    open(container, "Edit");
    const card = container.querySelector("[data-tool-diff]")!;
    expect(container.querySelector("[data-tool-diff]")).not.toBeNull();
    expect(container.querySelector("[data-tool-card]")).toBeNull();
    expect([...card.querySelectorAll("[data-diff-line]")].map((r) => r.getAttribute("data-diff-line"))).toEqual(["del", "add"]);
    // The JSON it replaces is gone.
    expect(card.querySelector('[aria-label="Input"]')).toBeNull();
    expect(card.textContent).not.toContain('"old_string"');
  });

  it("uses the adapter's patch for real line numbers when the result carries one", () => {
    const { container } = mount(editCall([{ oldStart: 41, oldLines: 1, newStart: 41, newLines: 1, lines: ["-let a = 1;", "+let a = 2;"] }]));
    open(container, "Edit");
    const rows = [...container.querySelectorAll("[data-tool-diff] [data-diff-line]")].map((r) => r.textContent);
    expect(rows[0]).toMatch(/^41/);
    expect(rows[1]).toMatch(/^41/);
  });

  it("opens the Review scoped to this one call from the header, without folding the row", () => {
    const { container } = mount(editCall());
    const button = container.querySelector<HTMLElement>("[data-tool-open-diff]")!;
    expect(button.textContent).toBe("Open diff in the right panel");
    fireEvent.click(button);
    expect(openReview).toHaveBeenCalledWith(SESSION, { kind: "tool", toolCallId: "e1" }, "/repo/src/a.ts");
    expect(container.querySelector("[data-tool-card]")).toBeNull();
    expect(container.querySelector('[data-tool-header-actions] [data-diff-counts="+1 -1"]')).not.toBeNull();
  });

  it("shows every file of a Codex patch, each with its own counts", () => {
    const patch = ["*** Begin Patch", "*** Add File: src/new.rs", "+fn main() {}", "*** Update File: src/lib.rs", "@@", "-a", "+b", "*** End Patch"].join("\n");
    const { container } = mount([
      { kind: "user_message", data: { text: "go" } },
      { kind: "tool_call", data: { toolCallId: "c1", name: "apply_patch", input: { input: patch } } },
      { kind: "tool_result", data: { toolCallId: "c1", output: "ok" } },
    ]);
    open(container, "apply_patch");
    const files = container.querySelectorAll("[data-tool-file-row]");
    expect(files).toHaveLength(2);
    expect(files[0]!.textContent).toContain("new.rs");
    expect(files[1]!.querySelector("[data-diff-counts]")!.getAttribute("data-diff-counts")).toBe("+1 -1");
  });

  it("still draws the diff with no store behind the transcript, but offers no Review to open", () => {
    const { container } = mount(editCall(), { store: false });
    expect(container.querySelector("[data-tool-open-diff]")).toBeNull();
    open(container, "Edit");
    expect(container.querySelectorAll("[data-tool-diff] [data-diff-line]")).toHaveLength(2);
  });

  it("falls back to the raw input when the call has nothing readable as a diff", () => {
    const { container } = mount([
      { kind: "user_message", data: { text: "go" } },
      { kind: "tool_call", data: { toolCallId: "e1", name: "Edit", input: { note: "no path" } } },
      { kind: "tool_result", data: { toolCallId: "e1", output: "ok" } },
    ]);
    open(container, "Edit");
    expect(container.querySelector("[data-tool-card]")!.textContent).toContain('"note": "no path"');
    expect(container.querySelector("[data-tool-open-diff]")).toBeNull();
  });

  it("never shows a subagent's edit on the parent's row that reuses its id", () => {
    const { container } = mount([
      { kind: "user_message", data: { text: "go" } },
      { kind: "tool_call", data: { toolCallId: "x", name: "Edit", [SUBAGENT_ID_KEY]: "child", input: { file_path: "/repo/child.ts", old_string: "c", new_string: "C" } } },
      { kind: "tool_result", data: { toolCallId: "x", output: "ok", [SUBAGENT_ID_KEY]: "child" } },
      { kind: "tool_call", data: { toolCallId: "x", name: "Edit", input: { file_path: "/repo/parent.ts", old_string: "p", new_string: "P" } } },
      { kind: "tool_result", data: { toolCallId: "x", output: "ok" } },
    ]);
    open(container, "Edit");
    const card = container.querySelector("[data-tool-diff]")!;
    expect(card.textContent).toContain("P");
    expect(card.textContent).not.toContain("child.ts");
    fireEvent.click(container.querySelector("[data-tool-open-diff]")!);
    expect(openReview).toHaveBeenCalledWith(SESSION, { kind: "tool", toolCallId: "x" }, "/repo/parent.ts");
  });

  it("names the file for a Codex fileChange, whose card names none, and says when a deletion has no lines", () => {
    const { container } = mount([
      { kind: "user_message", data: { text: "go" } },
      { kind: "tool_call", data: { toolCallId: "f1", name: "fileChange", input: { changes: [{ path: "/repo/gone.rs", kind: { type: "delete" }, diff: "" }] } } },
      { kind: "tool_result", data: { toolCallId: "f1", output: "completed", isError: false, changes: [{ path: "/repo/gone.rs", kind: { type: "delete" }, diff: "" }] } },
    ]);
    open(container, "fileChange");
    const file = container.querySelector('[data-tool-diff-file="/repo/gone.rs"]')!;
    expect(container.querySelector("[data-tool-file-row]")?.textContent).toContain("Deletedgone.rs");
    expect(file.textContent).toContain("No line changes.");
  });

  it("shows a Write as its diff without duplicate input or output sections", () => {
    const { container } = mount([
      { kind: "user_message", data: { text: "go" } },
      { kind: "tool_call", data: { toolCallId: "w1", name: "Write", input: { file_path: "/repo/a.ts", content: "one\ntwo\nthree" } } },
      { kind: "tool_result", data: { toolCallId: "w1", output: "ok", isError: false, patch: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ["-2", "+two"] }] } },
    ]);
    open(container, "Write");
    const card = container.querySelector("[data-tool-diff]")!;
    expect(container.querySelector("[data-tool-input]")).toBeNull();
    expect(container.querySelector("[data-tool-result]")).toBeNull();
    expect(card.querySelectorAll("[data-diff-line]")).toHaveLength(2);
  });

  it("with no store, reads an overwrite from the row's own result rather than as a new file", () => {
    const { container } = mount(
      [
        { kind: "user_message", data: { text: "go" } },
        { kind: "tool_call", data: { toolCallId: "w1", name: "Write", input: { file_path: "/repo/a.ts", content: "one\ntwo" } } },
        { kind: "tool_result", data: { toolCallId: "w1", output: "The file /repo/a.ts has been updated successfully.", isError: false } },
      ],
      { store: false },
    );
    open(container, "Write");
    const diff = container.querySelector("[data-tool-diff]")!;
    expect(diff.textContent).toContain("rewritten");
    expect(diff.querySelectorAll('[data-diff-line="add"]')).toHaveLength(0);
  });

  it("says an unanswered edit has not been applied, and counts nothing for it", () => {
    const { container } = mount([
      { kind: "user_message", data: { text: "go" } },
      { kind: "tool_call", data: { toolCallId: "e1", name: "Edit", input: { file_path: "/repo/src/a.ts", old_string: "a", new_string: "b" } } },
    ]);
    expect(container.querySelector("[data-tool-header-actions] [data-diff-counts]")).toBeNull();
    expect(container.querySelector("[data-tool-open-diff]")).not.toBeNull();
    open(container, "Edit");
    expect(container.querySelector("[data-tool-diff] [role=status]")!.textContent).toMatch(/has not finished/);
  });

  it("renders Antigravity edit_file and write_file with FileToolCall rows, diffs, and Open diff", () => {
    const { container } = mount([
      { kind: "user_message", data: { text: "go" } },
      { kind: "tool_call", data: { toolCallId: "e1", name: "edit_file", input: { Path: "/repo/src/a.ts", Target: "let a = 1;", Replacement: "let a = 2;" } } },
      { kind: "tool_result", data: { toolCallId: "e1", output: "Made 1 replacement", isError: false } },
      { kind: "tool_call", data: { toolCallId: "w1", name: "write_file", input: { Path: "/repo/src/b.ts", Content: "export const ok = true;" } } },
      { kind: "tool_result", data: { toolCallId: "w1", output: "Created file.", isError: false } },
    ]);
    open(container, "edit_file");
    open(container, "write_file");
    const rows = container.querySelectorAll("[data-tool-file-row]");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Edited");
    expect(rows[0]!.textContent).toContain("a.ts");
    expect(rows[1]!.textContent).toContain("Created");
    expect(rows[1]!.textContent).toContain("b.ts");
    expect(container.querySelectorAll("[data-tool-diff] [data-diff-line]")).toHaveLength(3);
    expect(container.querySelectorAll("[data-tool-open-diff]")).toHaveLength(2);
  });
});
