import { describe, it, expect } from "vitest";
import { normalizeCodexRollout } from "./normalize.js";

// Fixtures below are shaped after REAL records observed in
// ~/.codex/sessions/2026/.../rollout-*.jsonl (Codex CLI 0.133.0).

describe("normalizeCodexRollout", () => {
  it("preserves the measured duration of completed and interrupted Codex turns", () => {
    for (const type of ["task_complete", "turn_aborted"]) {
      const normalize = (duration_ms: unknown) => normalizeCodexRollout(JSON.stringify({
        type: "event_msg", payload: { type, duration_ms },
      }));
      expect(normalize(82_777)).toEqual([{ kind: "status", data: { phase: type, durationMs: 82_777 } }]);
      expect(normalize(-1)).toEqual([{ kind: "status", data: { phase: type } }]);
    }
  });
  it("maps an agent_message event_msg to assistant_text", () => {
    const line = JSON.stringify({
      timestamp: "2026-06-08T13:17:48.612Z",
      type: "event_msg",
      payload: { type: "agent_message", message: "pong", phase: "final_answer", memory_citation: null },
    });
    // The line's own `timestamp` rides out as `occurredAt` (#455).
    expect(normalizeCodexRollout(line)).toEqual([
      { kind: "assistant_text", data: { text: "pong" }, occurredAt: "2026-06-08T13:17:48.612Z" },
    ]);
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
    expect(normalizeCodexRollout(line)).toEqual([
      { kind: "assistant_text", data: { text: "pong" }, occurredAt: "2026-06-08T13:17:48.612Z" },
    ]);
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

  it("drops a response_item.message with role user (the event_msg twin carries the turn)", () => {
    const parsed = {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Reply with the single word: pong" }],
      },
    };
    expect(normalizeCodexRollout(JSON.stringify(parsed))).toEqual([]);
  });

  it("maps a user_message event_msg to user_message", () => {
    const line = JSON.stringify({
      timestamp: "2026-08-05T21:27:24.198Z",
      type: "event_msg",
      payload: { type: "user_message", message: "Give a concrete verdict on one design question." },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "user_message",
        data: { text: "Give a concrete verdict on one design question." },
        occurredAt: "2026-08-05T21:27:24.198Z",
      },
    ]);
  });

  /*
    Codex 0.147 and later carry the human turn as an **item**, not as `user_message`.

    This twin matters as much as the Rust one: it is what a browser runs to render an encrypted
    archive, so without it an archived Codex conversation shows the agent talking to itself while the
    live view of the same session shows both sides.

    Measured on the machine this was found on: of 1,159 rollouts, 109 use the item form and **none**
    uses both, so the two paths cannot double-count.
  */
  it("maps an item_completed UserMessage to user_message, injections stripped", () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "UserMessage",
          id: "i-1",
          content: [{ type: "text", text: "<agents-instructions>all of AGENTS.md</agents-instructions> run the tests" }],
        },
      },
    });
    const events = normalizeCodexRollout(line);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("user_message");
    expect((events[0]!.data as { text: string }).text).toBe("run the tests");
  });

  it("preserves input images as user-message attachments", () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "UserMessage",
          content: [
            { type: "input_image", image_url: "data:image/png;base64,AAAA" },
            { type: "local_image", path: "C:\\Temp\\codex-clipboard.png" },
            { type: "text", text: "Inspect this" },
          ],
        },
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "user_message", data: {
      text: "Inspect this",
      attachments: [
        { mediaType: "image/png", base64: "AAAA", name: "image-1" },
        { mediaType: "image/*", path: "C:\\Temp\\codex-clipboard.png" },
      ],
    }}]);
  });

  it("preserves images when the only text is injected context", () => {
    const fullText = "<agents-instructions>Project notes</agents-instructions>";
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "item_completed", item: { type: "UserMessage", content: [
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        { type: "input_text", text: fullText },
      ] } },
    });
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "user_message", data: {
      text: "",
      fullText,
      injected: [{ kind: "agents_instructions", chars: fullText.length }],
      attachments: [{ mediaType: "image/png", base64: "AAAA", name: "image-1" }],
    } }]);
  });

  // `AgentMessage` and `Reasoning` items have exact `response_item` twins that
  // are already rendered, so claiming those here would print every agent paragraph twice.
  it("leaves a non-user item_completed as the status it always was", () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "item_completed", item: { type: "AgentMessage", id: "i-2", content: [{ type: "text", text: "on it" }] } },
    });
    expect(normalizeCodexRollout(line)).toEqual([{ kind: "status", data: { phase: "item_completed" } }]);
  });

  it("splits the AGENTS.md dump Codex prefixes to a user_message", () => {
    // 31 of 2,425 real user_message events open with the project's whole AGENTS.md and end with
    // the one line the person typed; the median payload was 16,922 characters.
    const dump = "<agents-instructions>\n# Project Instructions (root)\n\n## Layout\n- frontend/\n</agents-instructions>";
    const message = `${dump}\n\nsetup the project`;
    const line = JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "user_message",
        data: {
          text: "setup the project",
          fullText: message,
          injected: [{ kind: "agents_instructions", chars: dump.length }],
        },
      },
    ]);
  });

  it("demotes a user_message that is nothing but injected instructions to a status", () => {
    const dump = "<agents-instructions>\n# Project Instructions (root)\n</agents-instructions>";
    const line = JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: dump } });
    expect(normalizeCodexRollout(line)).toEqual([
      { kind: "status", data: { phase: "agents_instructions", detail: dump } },
    ]);
  });

  it("drops an encrypted reasoning record instead of dumping the blob", () => {
    // summary: [] in all 3,994 reasoning records of a 670-rollout sample.
    const parsed = {
      type: "response_item",
      payload: { type: "reasoning", summary: [], encrypted_content: "gAAAAABqdDsHPrtRcl_g..." },
    };
    expect(normalizeCodexRollout(JSON.stringify(parsed))).toEqual([]);
  });

  it("maps a reasoning record that does carry a summary to a thinking status", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Checking the config" }], encrypted_content: "..." },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      { kind: "status", data: { phase: "thinking", detail: "Checking the config" } },
    ]);
  });

  it("drops an unparseable line instead of emitting raw JSON", () => {
    expect(normalizeCodexRollout("{not json")).toEqual([]);
  });

  it("drops an assistant message with no extractable text", () => {
    const parsed = {
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "input_image", image_url: "data:..." }] },
    };
    expect(normalizeCodexRollout(JSON.stringify(parsed))).toEqual([]);
  });

  it("reports an unclassified record once, and keeps it raw only under rawUnknownLines", () => {
    const parsed = { type: "cadre_unknown_record", payload: { type: "wat" } };
    const line = JSON.stringify(parsed);
    const seen: string[] = [];
    expect(normalizeCodexRollout(line, { onUnknown: (t) => seen.push(t) })).toEqual([]);
    expect(seen).toEqual(["cadre_unknown_record"]);
    expect(normalizeCodexRollout(line, { onUnknown: () => {}, rawUnknownLines: true })).toEqual([
      { kind: "transcript_line", data: { raw: line, parsed } },
    ]);
  });

  it("joins an array-shaped tool output into tool_result text", () => {
    // 891 of 3,891 observed outputs are arrays of input_text parts (apply_patch, MCP).
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        id: "ctco_019fe1d6",
        call_id: "call_Q52LOFSlalBmJlLfibG54gFG",
        output: [
          { type: "input_text", text: "Script failed\nWall time 1.7 seconds\nOutput:\n" },
          { type: "input_text", text: "Script error:\nExit code: 1" },
        ],
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "tool_result",
        data: {
          toolCallId: "call_Q52LOFSlalBmJlLfibG54gFG",
          output: "Script failed\nWall time 1.7 seconds\nOutput:\n\nScript error:\nExit code: 1",
          isError: false,
        },
      },
    ]);
  });

  it("replaces image parts of a tool output with a marker instead of the data URL", () => {
    // 792 real outputs are nothing but an input_image part holding a base64 PNG.
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_Jk2g4wNt",
        output: [
          { type: "input_text", text: "screenshot taken" },
          { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAABOY" },
        ],
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "tool_result",
        data: { toolCallId: "call_Jk2g4wNt", output: "screenshot taken\n[input_image]", isError: false },
      },
    ]);
  });

  it("drops an event_msg with no payload type rather than emitting [status] undefined", () => {
    const seen: string[] = [];
    expect(normalizeCodexRollout(JSON.stringify({ type: "event_msg", payload: { message: "x" } }), { onUnknown: (t) => seen.push(t) })).toEqual([]);
    expect(seen).toEqual(["event_msg/<no-type>"]);
  });

  it("maps a web_search_call to a tool_call carrying the query", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "web_search_call",
        status: "completed",
        action: { type: "search", query: "rust-socketio reconnect", queries: ["rust-socketio reconnect"] },
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "tool_call",
        data: {
          name: "web_search",
          input: { type: "search", query: "rust-socketio reconnect", queries: ["rust-socketio reconnect"] },
        },
      },
    ]);
  });

  it("gives a web_search_call its id, so the WebSearch item after it can answer it", () => {
    const call = JSON.stringify({
      type: "response_item",
      payload: { type: "web_search_call", id: "ws_092", status: "completed", action: { type: "search", query: "rust stable" } },
    });
    expect(normalizeCodexRollout(call)[0]?.data).toMatchObject({ toolCallId: "ws_092", name: "web_search" });
    const item = JSON.stringify({
      type: "event_msg",
      payload: { type: "item_completed", item: { type: "WebSearch", id: "ws_092", query: "rust stable" } },
    });
    expect(normalizeCodexRollout(item)).toEqual([
      { kind: "tool_result", data: { toolCallId: "ws_092", output: "", isError: false } },
    ]);
  });

  // The Rust twin (`codex_tail/items.rs`) has the measurements; these pin the same shapes here,
  // because this copy is what a browser runs on an encrypted archive.
  describe("tool items a rollout persists", () => {
    const completed = (item: unknown) =>
      normalizeCodexRollout(JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item } }));

    it("turns a FileChange into the fileChange pair a live session emits", () => {
      const events = completed({
        type: "FileChange",
        id: "exec-b9496",
        status: "completed",
        changes: {
          "/p/a.rs": { type: "update", unified_diff: "@@ -1 +1 @@\n-a\n+b\n", move_path: null },
          "/p/new.rs": { type: "add", content: "fn main() {}\n" },
          "/p/old.rs": { type: "delete", content: "gone\n" },
        },
      });
      const changes = [
        { path: "/p/a.rs", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
        { path: "/p/new.rs", kind: { type: "add" }, diff: "fn main() {}\n" },
        { path: "/p/old.rs", kind: { type: "delete" }, diff: "gone\n" },
      ];
      expect(events).toEqual([
        { kind: "tool_call", data: { toolCallId: "exec-b9496", name: "fileChange", input: { changes } } },
        { kind: "tool_result", data: { toolCallId: "exec-b9496", output: "completed", isError: false, changes } },
      ]);
    });

    it("gives a FileChange under a shell call's id an id of its own", () => {
      const events = completed({
        type: "FileChange", id: "call_abc", status: "completed",
        changes: { "/p/a.rs": { type: "update", unified_diff: "@@ -1 +1 @@\n-a\n+b\n", move_path: null } },
      });
      expect(events.map((e) => (e.data as { toolCallId: string }).toolCallId)).toEqual(["call_abc:fileChange", "call_abc:fileChange"]);
    });

    it("turns a nested CommandExecution into a commandExecution with its parse, exit code and duration", () => {
      const events = completed({
        type: "CommandExecution",
        id: "exec-548f",
        command: ["/bin/zsh", "-lc", "sed -n '1,185p' src/a.tsx"],
        cwd: "file:///repo",
        parsed_cmd: [{ type: "read", cmd: "sed -n '1,185p' src/a.tsx", name: "a.tsx", path: "src/a.tsx" }],
        status: "failed",
        aggregated_output: "sed: src/a.tsx: No such file",
        exit_code: 1,
        duration: { secs: 2, nanos: 500_000_000 },
      });
      expect(events).toEqual([
        {
          kind: "tool_call",
          data: {
            toolCallId: "exec-548f",
            name: "commandExecution",
            input: {
              command: "sed -n '1,185p' src/a.tsx",
              cwd: "/repo",
              commandActions: [{ type: "read", command: "sed -n '1,185p' src/a.tsx", name: "a.tsx", path: "src/a.tsx" }],
            },
          },
        },
        {
          kind: "tool_result",
          data: { toolCallId: "exec-548f", output: "sed: src/a.tsx: No such file", isError: true, exitCode: 1, durationMs: 2500 },
        },
      ]);
    });

    it("does not draw a nested command with no verdict as a success", () => {
      const isError = (extra: Record<string, unknown>) =>
        (completed({ type: "CommandExecution", id: "exec-1", command: ["git", "commit"], aggregated_output: "[main abc1234] x", ...extra })[1]!.data as { isError: boolean }).isError;
      expect(isError({})).toBe(true);
      expect(isError({ status: "declined" })).toBe(true);
      expect(isError({ status: "completed" })).toBe(false);
      expect(isError({ exit_code: 0 })).toBe(false);
    });

    it("does not draw a direct command's item a second time", () => {
      expect(completed({ type: "CommandExecution", id: "call_xyz", command: ["ls"], exit_code: 0 })).toEqual([]);
    });

    it("turns an ImageView into a view_image call on its path", () => {
      expect(completed({ type: "ImageView", id: "exec-52171", path: "file:///repo/shot.png" })[0]).toEqual({
        kind: "tool_call",
        data: { toolCallId: "exec-52171", name: "view_image", input: { path: "/repo/shot.png" } },
      });
    });
  });

  it("maps tool_search_call / tool_search_output to a paired tool_call and tool_result", () => {
    const call = JSON.stringify({
      type: "response_item",
      payload: {
        type: "tool_search_call",
        call_id: "call_r10RqDqM",
        status: "completed",
        execution: "client",
        arguments: { query: "use-workflow workflow tool" },
      },
    });
    const output = JSON.stringify({
      type: "response_item",
      payload: { type: "tool_search_output", call_id: "call_r10RqDqM", status: "completed", tools: [] },
    });
    expect(normalizeCodexRollout(call)).toEqual([
      { kind: "tool_call", data: { toolCallId: "call_r10RqDqM", name: "tool_search", input: { query: "use-workflow workflow tool" } } },
    ]);
    expect(normalizeCodexRollout(output)).toEqual([
      { kind: "tool_result", data: { toolCallId: "call_r10RqDqM", output: "[]", isError: false } },
    ]);
  });

  it("maps a sub-agent's message (multi-agent mode) to assistant_text", () => {
    const persisted = JSON.stringify({
      type: "response_item",
      payload: {
        type: "agent_message",
        author: "/root/workflow_skill_baseline",
        recipient: "/root",
        content: [{ type: "input_text", text: "Message Type: FINAL_ANSWER\nPayload:\ndone" }],
      },
    });
    const live = JSON.stringify({
      type: "inter_agent_communication",
      payload: {
        author: "/root/noop",
        recipient: "/root",
        content: "Message Type: FINAL_ANSWER\nPayload:\ndone",
        trigger_turn: false,
      },
    });
    const metadata = JSON.stringify({ type: "inter_agent_communication_metadata", payload: { trigger_turn: false } });
    const expected = [{ kind: "assistant_text", data: { text: "Message Type: FINAL_ANSWER\nPayload:\ndone" } }];
    expect(normalizeCodexRollout(persisted)).toEqual(expected);
    expect(normalizeCodexRollout(live)).toEqual(expected);
    expect(normalizeCodexRollout(metadata)).toEqual([]);
  });

  it("maps an image_generation_call to a tool_call without the image bytes", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "image_generation_call",
        id: "ig_0d2f5883",
        status: "generating",
        revised_prompt: "Create a 512x512 PNG game sprite…",
        result: "iVBORw0KGgoAAAANSUhEUgAA…",
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "tool_call",
        data: { toolCallId: "ig_0d2f5883", name: "image_generation", input: { prompt: "Create a 512x512 PNG game sprite…" } },
      },
    ]);
  });

  it("maps an image_generation_end to the call's result, carrying saved_path and never the bytes", () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "image_generation_end",
        call_id: "ig_0d2f5883",
        status: "completed",
        result: "iVBORw0KGgoAAAANSUhEUgAA…",
        saved_path: "/home/me/.codex/generated_images/s1/ig_0d2f5883.png",
      },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      {
        kind: "tool_result",
        data: { toolCallId: "ig_0d2f5883", output: "/home/me/.codex/generated_images/s1/ig_0d2f5883.png", isError: false },
      },
    ]);
  });

  it("ends a failed image generation as an errored result with no path", () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "image_generation_end", call_id: "ig_1", status: "failed", result: "", failure: { message: "blocked" } },
    });
    expect(normalizeCodexRollout(line)).toEqual([
      { kind: "tool_result", data: { toolCallId: "ig_1", output: "", isError: true } },
    ]);
  });

  it("preserves turn model and effort, drops world_state, and maps compacted to a status", () => {
    const turnContext = JSON.stringify({
      type: "turn_context",
      payload: { turn_id: "6", cwd: "E:\\x", model: "gpt-5.6-sol", approval_policy: "never", effort: "high" },
    });
    const worldState = JSON.stringify({
      type: "world_state",
      payload: { full: true, state: { agents_md: { text: "# Global Codex Instructions" } } },
    });
    const compacted = JSON.stringify({
      type: "compacted",
      payload: { message: "Another language model started to solve this problem…" },
    });
    expect(normalizeCodexRollout(turnContext)).toEqual([{ kind: "status", data: { phase: "session_metadata", model: "gpt-5.6-sol", approvalPolicy: "never", reasoningEffort: "high" } }]);
    expect(normalizeCodexRollout(worldState)).toEqual([]);
    expect(normalizeCodexRollout(compacted)).toEqual([
      { kind: "status", data: { phase: "compacted", detail: "Another language model started to solve this problem…" } },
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

  it("leaves an unreadable or missing stamp undated rather than dropping the event (#455)", () => {
    // Every real rollout line carries one (1,271 of 1,271 sampled), but a stamp this build cannot
    // parse must degrade to "undated" and never to a `ts` a renderer would read as `NaN`.
    for (const timestamp of [undefined, null, "", "later", 1_755_000_000_000]) {
      const line = JSON.stringify({
        timestamp,
        type: "event_msg",
        payload: { type: "agent_message", message: "done" },
      });
      expect(normalizeCodexRollout(line), String(timestamp)).toEqual([
        { kind: "assistant_text", data: { text: "done" } },
      ]);
    }
  });
});
