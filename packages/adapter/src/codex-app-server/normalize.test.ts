import { describe, it, expect } from "vitest";
import { normalizeAppServerNotification } from "./normalize.js";

describe("normalizeAppServerNotification", () => {
  it("maps agentMessage delta to assistant_text", () => {
    expect(normalizeAppServerNotification("item/agentMessage/delta", { delta: "hel" }))
      .toEqual([{ kind: "assistant_text", data: { text: "hel" } }]);
  });

  it("maps turn lifecycle to status", () => {
    expect(normalizeAppServerNotification("turn/started", {}))
      .toEqual([{ kind: "status", data: { phase: "turn/started" } }]);
    expect(normalizeAppServerNotification("turn/completed", { usage: { x: 1 } }))
      .toEqual([{ kind: "status", data: { phase: "turn/completed", detail: { usage: { x: 1 } } } }]);
  });

  it("maps error notification to error", () => {
    expect(normalizeAppServerNotification("error", { message: "kaboom" }))
      .toEqual([{ kind: "error", data: { message: "kaboom" } }]);
  });

  it("maps a started command item to tool_call", () => {
    expect(normalizeAppServerNotification("item/started", { item: { id: "i-1", type: "commandExecution", command: "ls" } }))
      .toEqual([{ kind: "tool_call", data: { toolCallId: "i-1", name: "commandExecution", input: { command: "ls" } } }]);
  });

  it("drops unrecognized notifications", () => {
    expect(normalizeAppServerNotification("thread/tokenUsage/updated", {})).toEqual([]);
  });
});
