import type { NormalizedEvent } from "../types.js";

/**
 * Maps one line of a Codex rollout JSONL file to zero or more normalized
 * events for read-only mirroring. Pure.
 *
 * Record shapes confirmed against a real ~/.codex rollout (Codex CLI 0.133.0):
 * each line is `{ timestamp, type, payload }`.
 *   - `session_meta` -> metadata (dropped; locate handles it)
 *   - `event_msg` with `payload.type` in { agent_message, task_started,
 *     task_complete, error, ... } -> the live event stream
 *   - `response_item` with `payload.type` in { message, function_call,
 *     function_call_output, custom_tool_call, custom_tool_call_output,
 *     reasoning, ... } -> the persisted model I/O
 * Unrecognized records and parse failures fall back to `transcript_line`.
 */
export function normalizeCodexRollout(line: string): NormalizedEvent[] {
  let parsed: any;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [{ kind: "transcript_line", data: { raw: line } }];
  }
  const fallback: NormalizedEvent[] = [{ kind: "transcript_line", data: { raw: line, parsed } }];
  if (!parsed || typeof parsed !== "object") return fallback;

  switch (parsed.type) {
    case "session_meta":
      return [];
    case "event_msg":
      return eventMsg(parsed.payload, fallback);
    case "response_item":
      return responseItem(parsed.payload, fallback);
    default:
      return fallback;
  }
}

function eventMsg(payload: any, fallback: NormalizedEvent[]): NormalizedEvent[] {
  if (!payload || typeof payload !== "object") return fallback;
  switch (payload.type) {
    case "agent_message": {
      const text = typeof payload.message === "string" ? payload.message : "";
      return text ? [{ kind: "assistant_text", data: { text } }] : fallback;
    }
    case "error":
      return [{ kind: "error", data: { message: messageOf(payload) } }];
    case "token_count":
      // Recurs every turn; would spam the mirror transcript — drop it, matching
      // the app-server normalizer's convention for token-usage notifications.
      return [];
    default:
      // Lifecycle and other event types (task_started, task_complete,
      // turn_aborted, user_message, ...): surface as status.
      return [{ kind: "status", data: { phase: String(payload.type) } }];
  }
}

function responseItem(payload: any, fallback: NormalizedEvent[]): NormalizedEvent[] {
  if (!payload || typeof payload !== "object") return fallback;
  switch (payload.type) {
    case "message": {
      if (payload.role !== "assistant") return fallback;
      const text = textOfContent(payload.content);
      return text ? [{ kind: "assistant_text", data: { text } }] : fallback;
    }
    case "function_call": {
      if (typeof payload.call_id !== "string") return fallback;
      return [
        {
          kind: "tool_call",
          data: { toolCallId: payload.call_id, name: String(payload.name ?? ""), input: parseArgs(payload.arguments) },
        },
      ];
    }
    case "custom_tool_call": {
      if (typeof payload.call_id !== "string") return fallback;
      // custom_tool_call carries a raw string body (e.g. an apply_patch diff),
      // unlike function_call whose arguments is a JSON string parsed into an
      // object directly — so the two shapes intentionally differ.
      return [
        {
          kind: "tool_call",
          data: { toolCallId: payload.call_id, name: String(payload.name ?? ""), input: { input: payload.input } },
        },
      ];
    }
    case "function_call_output":
    case "custom_tool_call_output": {
      if (typeof payload.call_id !== "string") return fallback;
      const out = payload.output;
      if (typeof out !== "string") return fallback; // e.g. input_image arrays
      // isError is conservatively false: rollout output records don't expose an
      // exit code, unlike the codex-sdk/app-server normalizers which derive it.
      return [{ kind: "tool_result", data: { toolCallId: payload.call_id, output: out, isError: false } }];
    }
    default:
      return fallback;
  }
}

/** Joins the text from a Codex message `content` array. Real assistant
 * content is an array of `{ type: "output_text", text }`; user/developer
 * content uses `input_text`. Returns "" if no text parts are present. */
function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p && typeof p === "object" && typeof (p as any).text === "string")
    .map((p) => (p as any).text as string)
    .join("\n");
}

/** function_call `arguments` is a JSON string; parse it, else keep raw. */
function parseArgs(args: unknown): unknown {
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args);
  } catch {
    return { raw: args };
  }
}

function messageOf(x: any): string {
  if (x && typeof x === "object" && typeof x.message === "string") return x.message;
  return String(x ?? "error");
}
