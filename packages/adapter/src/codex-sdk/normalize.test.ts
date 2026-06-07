import { describe, it, expect } from "vitest";
import { normalizeCodexSdk } from "./normalize.js";

describe("normalizeCodexSdk", () => {
  it("maps a completed agent_message item to assistant_text", () => {
    const ev = { type: "item.completed", item: { type: "agent_message", text: "hello" } };
    expect(normalizeCodexSdk(ev)).toEqual([{ kind: "assistant_text", data: { text: "hello" } }]);
  });

  it("maps a started command item to tool_call", () => {
    const ev = {
      type: "item.started",
      item: { type: "command_execution", id: "c-1", command: "ls -la" },
    };
    expect(normalizeCodexSdk(ev)).toEqual([
      { kind: "tool_call", data: { toolCallId: "c-1", name: "command_execution", input: { command: "ls -la" } } },
    ]);
  });

  it("maps a completed command item to tool_result", () => {
    const ev = {
      type: "item.completed",
      item: { type: "command_execution", id: "c-1", aggregated_output: "out", exit_code: 0 },
    };
    expect(normalizeCodexSdk(ev)).toEqual([
      { kind: "tool_result", data: { toolCallId: "c-1", output: "out", isError: false } },
    ]);
  });

  it("maps turn.completed to status and turn.failed/error item to error", () => {
    expect(normalizeCodexSdk({ type: "turn.completed", usage: { input_tokens: 1 } }))
      .toEqual([{ kind: "status", data: { phase: "turn.completed", detail: { input_tokens: 1 } } }]);
    expect(normalizeCodexSdk({ type: "turn.failed", error: { message: "nope" } }))
      .toEqual([{ kind: "error", data: { message: "nope" } }]);
    expect(normalizeCodexSdk({ type: "item.completed", item: { type: "error", message: "bad" } }))
      .toEqual([{ kind: "error", data: { message: "bad" } }]);
  });

  it("drops unknown events", () => {
    expect(normalizeCodexSdk({ type: "thread.started" })).toEqual([
      { kind: "status", data: { phase: "thread.started" } },
    ]);
    expect(normalizeCodexSdk({ type: "mystery" })).toEqual([]);
    expect(normalizeCodexSdk(null)).toEqual([]);
  });
});
