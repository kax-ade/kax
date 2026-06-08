import { describe, it, expect } from "vitest";
import { normalizeCodexRollout } from "./normalize.js";

// Fixtures below are shaped after REAL records observed in
// ~/.codex/sessions/2026/.../rollout-*.jsonl (Codex CLI 0.133.0).

describe("normalizeCodexRollout", () => {
  it("maps an agent_message event_msg to assistant_text", () => {
    const line = JSON.stringify({
      timestamp: "2026-06-08T13:17:48.612Z",
      type: "event_msg",
      payload: { type: "agent_message", message: "pong", phase: "final_answer", memory_citation: null },
    });
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "assistant_text", data: { text: "pong" } }]);
  });

  it("maps an assistant response_item.message (output_text content) to assistant_text", () => {
    const line = JSON.stringify({
      timestamp: "2026-06-08T13:17:48.612Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "pong" }],
        phase: "final_answer",
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "assistant_text", data: { text: "pong" } }]);
  });

  it("joins multiple assistant content parts", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [
          { type: "output_text", text: "hello" },
          { type: "output_text", text: "world" },
        ],
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "assistant_text", data: { text: "hello\nworld" } }]);
  });

  it("maps a task_started event_msg to status", () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "task_started", turn_id: "t1", started_at: 1780924660 },
    });
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "status", data: { phase: "task_started" } }]);
  });

  it("maps a task_complete event_msg to status", () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "task_complete", turn_id: "t1", last_agent_message: "pong" },
    });
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "status", data: { phase: "task_complete" } }]);
  });

  it("maps an error event_msg to error", () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "error", message: "boom" },
    });
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "error", data: { message: "boom" } }]);
  });

  it("maps a function_call response_item to tool_call", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "shell_command",
        arguments: '{"command":"ls","workdir":"/x"}',
        call_id: "call_abc",
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "tool_call",
        data: { toolCallId: "call_abc", name: "shell_command", input: { command: "ls", workdir: "/x" } },
      },
    ]);
  });

  it("maps a function_call_output response_item (string output) to tool_result", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_abc",
        output: "Exit code: 0\nWall time: 0.2 seconds\nOutput:\nok",
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "tool_result",
        data: {
          toolCallId: "call_abc",
          output: "Exit code: 0\nWall time: 0.2 seconds\nOutput:\nok",
          isError: false,
        },
      },
    ]);
  });

  it("maps a custom_tool_call (apply_patch) to tool_call", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        status: "completed",
        call_id: "call_patch",
        name: "apply_patch",
        input: "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch",
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "tool_call",
        data: {
          toolCallId: "call_patch",
          name: "apply_patch",
          input: { input: "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch" },
        },
      },
    ]);
  });

  it("maps a custom_tool_call_output to tool_result", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_patch",
        output: "Exit code: 0\nOutput:\nSuccess. Updated the following files:\nA a.txt",
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "tool_result",
        data: {
          toolCallId: "call_patch",
          output: "Exit code: 0\nOutput:\nSuccess. Updated the following files:\nA a.txt",
          isError: false,
        },
      },
    ]);
  });

  it("returns [] for session_meta", () => {
    const line = JSON.stringify({
      type: "session_meta",
      payload: { id: "019ea761", cwd: "/x", cli_version: "0.133.0" },
    });
    expect(normalizeCodexRollout(line)).toEqual([]);
  });

  it("falls back to transcript_line for a non-assistant response_item.message (user)", () => {
    const parsed = {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Reply with the single word: pong" }],
      },
    };
    expect(normalizeCodexRollout(JSON.stringify(parsed))).toEqual([
      { kind: "transcript_line", data: { raw: JSON.stringify(parsed), parsed } },
    ]);
  });

  it("falls back to transcript_line for an unrecognized record (reasoning)", () => {
    const parsed = { type: "response_item", payload: { type: "reasoning", summary: [], encrypted_content: "..." } };
    expect(normalizeCodexRollout(JSON.stringify(parsed))).toEqual([
      { kind: "transcript_line", data: { raw: JSON.stringify(parsed), parsed } },
    ]);
  });

  it("falls back to transcript_line {raw} (no parsed) on JSON parse failure", () => {
    const line = "{not json";
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "transcript_line", data: { raw: line } }]);
  });

  it("falls back to transcript_line when assistant content has no extractable text", () => {
    const parsed = {
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "input_image", image_url: "data:..." }] },
    };
    expect(normalizeCodexRollout(JSON.stringify(parsed))).toEqual([
      { kind: "transcript_line", data: { raw: JSON.stringify(parsed), parsed } },
    ]);
  });

  it("returns [] for a token_count event_msg (noise suppression)", () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "token_count", input_tokens: 412, output_tokens: 18, turn_id: "t1" },
    });
    expect(normalizeCodexRollout(line)).toEqual([]);
  });

  it("maps a function_call with non-JSON arguments to tool_call (raw preserved, no throw)", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "shell_command",
        arguments: "not valid json {{{",
        call_id: "call_bad",
      },
    });
    const result = normalizeCodexRollout(line);
    expect(result).toHaveLength(1);
    expect(result[0].kind).toBe("tool_call");
    const input = (result[0] as any).data.input;
    // parseArgs catches the JSON error and wraps the raw string under `raw`
    expect(typeof input.raw).toBe("string");
    expect(input.raw).toBe("not valid json {{{");
  });
});
