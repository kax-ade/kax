import { extractCodexHumanInput } from "../mirror/human-input.js";
import {
  humanTurn,
  stamped,
  unclassifiedRecord,
  vendorTimestamp,
  type TranscriptNormalizeOptions,
} from "../mirror/transcript.js";
import type { NormalizedEvent } from "../types.js";
import type { VendorRecord } from "../vendor-record.js";
import { toolItem } from "./items.js";

/**
 * Maps one line of a Codex rollout JSONL file to zero or more normalized
 * events for read-only mirroring. A function of its input alone, except that it
 * reports anything it had to drop through `opts.onUnknown`.
 *
 * Each line is `{ timestamp, type, payload }`. Shapes confirmed against 670 real
 * `~/.codex/sessions` rollouts (Codex CLI 0.133.0 - 0.147.0). As with the Claude
 * transcript normalizer, an unclassified record is **dropped** rather than dumped
 * into the conversation as raw JSONL: the old fallback rendered 26% of the lines
 * of a real 20,440-line sample as raw JSON, four fifths of that being `reasoning`
 * records whose payload is an opaque encrypted blob.
 *
 *   session_meta                       -> dropped (locate handles it)
 *   turn_context                       -> status: model and reasoning effort
 *   world_state                        -> dropped: a re-dump of AGENTS.md and
 *                                        friends back into the model's prompt
 *   inter_agent_communication_metadata -> dropped: `{ trigger_turn }` and nothing else
 *   inter_agent_communication          -> assistant_text: a sub-agent reporting back
 *   compacted                          -> status, with the handoff summary in `detail`
 *   event_msg                          -> the live event stream (see eventMsg)
 *   response_item                      -> the persisted model I/O (see responseItem)
 */
export function normalizeCodexRollout(
  line: string,
  opts: TranscriptNormalizeOptions = {},
): NormalizedEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return unclassified(line, "<unparseable>", opts);
  }
  if (!parsed || typeof parsed !== "object") return unclassified(line, "<non-object>", opts, parsed);

  // **Issue #455.** `timestamp` is the first field of every rollout line — named in this file's
  // header since the mirror shipped, and until now read by nobody — and it is when the event
  // happened. Read once for the whole line, so no arm can be forgotten.
  return stamped(classifyLine(parsed as VendorRecord, line, opts), vendorTimestamp(parsed));
}

function classifyLine(parsed: VendorRecord, line: string, opts: TranscriptNormalizeOptions): NormalizedEvent[] {
  switch (parsed.type) {
    case "session_meta":
    case "world_state":
    case "inter_agent_communication_metadata":
      return [];
    case "turn_context": {
      const data: Record<string, string> = { phase: "session_metadata" };
      for (const [source, target] of [["model", "model"], ["effort", "reasoningEffort"], ["approval_policy", "approvalPolicy"]] as const) {
        const value = parsed.payload?.[source];
        if (typeof value === "string" && value.trim()) data[target] = value;
      }
      return Object.keys(data).length > 1 ? [{ kind: "status", data }] : [];
    }
    case "inter_agent_communication": {
      // Codex's multi-agent mode: a sub-agent reporting back to its parent. The
      // text is what the parent conversation shows, so it reads as assistant output.
      const text = textOfContent(parsed.payload?.content);
      return text ? [{ kind: "assistant_text", data: { text } }] : [];
    }
    case "compacted":
      return [{ kind: "status", data: detailed("compacted", parsed.payload?.message) }];
    case "event_msg":
      return eventMsg(parsed.payload, line, opts, parsed);
    case "response_item":
      return responseItem(parsed.payload, line, opts, parsed);
    default:
      return unclassified(line, String(parsed.type), opts, parsed);
  }
}

function unclassified(
  line: string,
  type: string,
  opts: TranscriptNormalizeOptions,
  parsed?: unknown,
): NormalizedEvent[] {
  return unclassifiedRecord("codex-tail", line, type, opts, parsed);
}

function detailed(phase: string, detail: unknown): { phase: string; detail?: unknown } {
  return typeof detail === "string" && detail.length > 0 ? { phase, detail } : { phase };
}

function eventMsg(
  payload: VendorRecord | null | undefined,
  line: string,
  opts: TranscriptNormalizeOptions,
  parsed: unknown,
): NormalizedEvent[] {
  if (!payload || typeof payload !== "object") return unclassified(line, "event_msg/<no-payload>", opts, parsed);
  switch (payload.type) {
    case "agent_message": {
      const text = typeof payload.message === "string" ? payload.message : "";
      return text ? [{ kind: "assistant_text", data: { text } }] : [];
    }
    case "user_message": {
      // The human's turn — but not only theirs. The persisted `response_item` twin of this message
      // is dropped instead (see responseItem) because it also carries the AGENTS.md / environment
      // context Codex injects under the user role; this event carries a slice of the same problem,
      // since 31 of 2,425 observed messages open with the project's whole AGENTS.md wrapped in
      // `<agents-instructions>` and end with the one line the person actually typed. `humanTurn`
      // separates them and keeps the payload verbatim on the event.
      const text = typeof payload.message === "string" ? payload.message : "";
      return humanTurn(text, extractCodexHumanInput);
    }
    case "item_completed": {
      /*
        Where a human turn lives on Codex 0.147 and later — the same branch `codex_tail/normalize.rs`
        grew, and for the same reason. The `user_message` arm above is the only path to a human turn,
        and current Codex stopped writing it: the client moved to an *item* stream and the person's
        turn arrives as `item_completed` carrying `item: { type: "UserMessage", content }`.

        This twin has to keep pace because it is not a copy for its own sake: it is what a **browser**
        runs to render an end-to-end encrypted archive, where no Rust exists in the page (see the
        package's own note). An archived Codex conversation would otherwise show the agent talking to
        itself while the live view of the same session showed both sides.

        Measured over the 1,159 rollouts on the machine this was found on: no rollout emits both
        forms, so the two paths cannot double-count and neither needs state.
        `Reasoning` and `AgentMessage` items have exact `response_item` twins that are already
        rendered, so claiming those here would print every agent paragraph twice.
      */
      const item = payload.item;
      // A tool that ran, as the call a live session draws for it. See `items.ts`.
      const tool = toolItem(item);
      if (tool) return tool;
      if (item && typeof item === "object" && (item as { type?: unknown }).type === "UserMessage") {
        // Through `humanTurn` like the event above it, so an `<agents-instructions>` wrapper is
        // stripped by the same rules rather than by a second copy of them.
      const content = (item as { content?: unknown }).content;
      return humanTurn(textOfContent(content), extractCodexHumanInput, contentAttachments(content));
      }
      return [{ kind: "status", data: { phase: "item_completed" } }];
    }
    case "error":
      return [{ kind: "error", data: { message: messageOf(payload) } }];
    case "image_generation_end": {
      // The call's result, carrying `saved_path` and never the base64 `result`: the desktop reads
      // the file through the daemon, under the viewer's own roots. Twin of the Rust arm.
      if (typeof payload.call_id !== "string") return [{ kind: "status", data: { phase: "image_generation_end" } }];
      const failure = payload.failure;
      return [
        {
          kind: "tool_result",
          data: {
            toolCallId: payload.call_id,
            output: typeof payload.saved_path === "string" ? payload.saved_path : "",
            isError: payload.status === "failed" || (failure !== undefined && failure !== null),
          },
        },
      ];
    }
    case "token_count":
      // Recurs every turn; would spam the mirror transcript — drop it, matching
      // the app-server normalizer's convention for token-usage notifications.
      return [];
    case "task_complete":
    case "turn_aborted": {
      const ms = payload.duration_ms;
      return [{ kind: "status", data: { phase: payload.type,
        ...(typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 0 ? { durationMs: ms } : {}),
      } }];
    }
    default:
      // Lifecycle and other event types (task_started, thread_goal_updated, ...): surface as status, which keeps a
      // type this build has never seen visible as a named marker instead of
      // vanishing. A payload with no `type` at all names nothing, so it is not a
      // status — it is a record we failed to read.
      return typeof payload.type === "string"
        ? [{ kind: "status", data: { phase: payload.type } }]
        : unclassified(line, "event_msg/<no-type>", opts, parsed);
  }
}

function responseItem(
  payload: VendorRecord | null | undefined,
  line: string,
  opts: TranscriptNormalizeOptions,
  parsed: unknown,
): NormalizedEvent[] {
  if (!payload || typeof payload !== "object") return unclassified(line, "response_item/<no-payload>", opts, parsed);
  switch (payload.type) {
    case "message": {
      // Only the assistant role renders. `developer` is the sandbox/skills preamble,
      // and `user` is either the AGENTS.md injection or a verbatim duplicate of an
      // `event_msg`/`user_message` (2,403 of 6,930 matched exactly across 670 real
      // rollouts; every rollout without the event_msg twin had exactly one, and it
      // was the AGENTS.md dump). Dropping it keeps human turns un-duplicated.
      if (payload.role !== "assistant") return [];
      const text = textOfContent(payload.content);
      return text ? [{ kind: "assistant_text", data: { text } }] : [];
    }
    case "agent_message": {
      // The persisted twin of `inter_agent_communication`: a sub-agent's message,
      // with the text in an input_text content array.
      const text = textOfContent(payload.content);
      return text ? [{ kind: "assistant_text", data: { text } }] : [];
    }
    case "image_generation_call": {
      // `result` is the generated image itself; it is deliberately not forwarded -
      // a base64 PNG in a transcript event is megabytes the reader cannot use.
      const id = typeof payload.id === "string" ? { toolCallId: payload.id } : {};
      return [{ kind: "tool_call", data: { ...id, name: "image_generation", input: { prompt: payload.revised_prompt } } }];
    }
    case "reasoning": {
      // `summary` was empty and `encrypted_content` opaque in all 3,994 observed
      // records — 20% of the sample's lines, every one of them previously a wall
      // of base64 in the transcript. An opaque record says nothing a reader can
      // use, so it is dropped; a summary, when the model is configured to emit
      // one, becomes the same `thinking` status the Claude normalizer produces.
      const text = textOfContent(payload.summary);
      return text ? [{ kind: "status", data: { phase: "thinking", detail: text } }] : [];
    }
    case "function_call": {
      if (typeof payload.call_id !== "string") return unclassified(line, "response_item/function_call", opts, parsed);
      return [
        {
          kind: "tool_call",
          data: { toolCallId: payload.call_id, name: String(payload.name ?? ""), input: parseArgs(payload.arguments) },
        },
      ];
    }
    case "custom_tool_call": {
      if (typeof payload.call_id !== "string")
        return unclassified(line, "response_item/custom_tool_call", opts, parsed);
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
    case "tool_search_call":
      if (typeof payload.call_id !== "string") return unclassified(line, "response_item/tool_search_call", opts, parsed);
      return [
        {
          kind: "tool_call",
          data: { toolCallId: payload.call_id, name: "tool_search", input: payload.arguments },
        },
      ];
    case "web_search_call":
      // No call_id, but an `id` — the one the `WebSearch` item after it carries, which `items.ts`
      // turns into this call's result. An id-less one (an older build) still renders, unpaired.
      return [
        {
          kind: "tool_call",
          data: { ...(typeof payload.id === "string" ? { toolCallId: payload.id } : {}), name: "web_search", input: payload.action },
        },
      ];
    case "function_call_output":
    case "custom_tool_call_output": {
      if (typeof payload.call_id !== "string") return unclassified(line, `response_item/${payload.type}`, opts, parsed);
      // isError is conservatively false: rollout output records don't expose an
      // exit code, unlike the app-server normalizer which derives it.
      return [{ kind: "tool_result", data: { toolCallId: payload.call_id, output: outputText(payload.output), isError: false } }];
    }
    case "tool_search_output": {
      if (typeof payload.call_id !== "string")
        return unclassified(line, "response_item/tool_search_output", opts, parsed);
      return [
        {
          kind: "tool_result",
          data: { toolCallId: payload.call_id, output: jsonOf(payload.tools), isError: false },
        },
      ];
    }
    default:
      return unclassified(line, `response_item/${String(payload.type)}`, opts, parsed);
  }
}

/**
 * A tool output is a plain string (57,069 of 66,564 observed) or an array of
 * parts (9,495): `input_text` parts carrying the text, and `input_image` parts
 * carrying a base64 data URL — 792 outputs are *nothing but* images. The array
 * form used to fall through to raw JSON, so those data URLs already reached the
 * transcript; they are now replaced by a `[input_image]` marker rather than
 * copied into an event, while the text parts render normally.
 */
function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map(partText).join("\n");
  // No non-string, non-array output was observed. JSON is the right rendering for
  // one if it appears: `tool_result.output` is a tool payload, where structured
  // data belongs — unlike the conversation, where raw JSON was the bug.
  return jsonOf(output);
}

function partText(part: unknown): string {
  if (!part || typeof part !== "object") return String(part);
  const text = (part as { text?: unknown }).text;
  if (typeof text === "string") return text;
  return `[${String((part as { type?: unknown }).type ?? "part")}]`;
}

/** Joins the text from a Codex message `content` array. Real assistant
 * content is an array of `{ type: "output_text", text }`; user/developer
 * content uses `input_text`. Returns "" if no text parts are present. */
function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string")
    .map((p) => (p as { text: string }).text)
    .join("\n");
}

function contentAttachments(content: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  let imageNumber = 0;
  const attachments = content.flatMap<Record<string, unknown>>((part) => {
    if (!part || typeof part !== "object") return [];
    const value = part as Record<string, unknown>;
    if (value.type === "local_image" && typeof value.path === "string" && value.path.length > 0 && value.path.length <= 4096) {
      return [{ mediaType: "image/*", path: value.path }];
    }
    if (value.type !== "input_image" && value.type !== "image") return [];
    const raw = typeof value.image_url === "string" ? value.image_url : typeof value.data === "string" ? value.data : "";
    const match = /^data:([^;,]+);base64,(.+)$/u.exec(raw);
    if (!match) return [];
    imageNumber += 1;
    return [{ mediaType: match[1]!, base64: match[2]!, name: `image-${imageNumber}` }];
  });
  return attachments.length > 0 ? { attachments } : undefined;
}

function jsonOf(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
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

function messageOf(x: unknown): string {
  if (x && typeof x === "object" && typeof (x as { message?: unknown }).message === "string") {
    return (x as { message: string }).message;
  }
  return String(x ?? "error");
}
