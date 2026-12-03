import { describe, it, expect } from "vitest";
import { normalizeClaude } from "./normalize.js";

describe("normalizeClaude", () => {
  it("maps assistant text and tool_use blocks", () => {
    const msg = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          null,
          { type: "text", text: "working on it" },
          { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "ls" } },
        ],
      },
    };
    expect(normalizeClaude(msg)).toEqual([
      { kind: "assistant_text", data: { text: "working on it" } },
      { kind: "tool_call", data: { toolCallId: "tu-1", name: "Bash", input: { command: "ls" } } },
    ]);
  });

  it("maps a user tool_result block", () => {
    const msg = {
      type: "user",
      message: {
        role: "user",
        content: [
          null,
          { type: "tool_result", tool_use_id: "tu-1", content: "file1\nfile2", is_error: false },
        ],
      },
    };
    expect(normalizeClaude(msg)).toEqual([
      { kind: "tool_result", data: { toolCallId: "tu-1", output: "file1\nfile2", isError: false } },
    ]);
  });

  it("maps result success to status and error subtype to error", () => {
    expect(normalizeClaude({ type: "result", subtype: "success", is_error: false, result: "done" }))
      .toEqual([{ kind: "status", data: { phase: "result", detail: "done" } }]);
    expect(normalizeClaude({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" }))
      .toEqual([{ kind: "error", data: { message: "boom" } }]);
  });

  it("maps system init to status and drops unknown messages", () => {
    expect(normalizeClaude({ type: "system", subtype: "init", session_id: "s" }))
      .toEqual([{ kind: "status", data: { phase: "init" } }]);
    expect(normalizeClaude({ type: "wat" })).toEqual([]);
    expect(normalizeClaude(null)).toEqual([]);
  });
});
