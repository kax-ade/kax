import type { NormalizedEvent } from "../types.js";
import type { VendorRecord } from "../vendor-record.js";

/** Maps one Claude Agent SDK message to zero or more normalized events. Pure. */
export function normalizeClaude(raw: unknown): NormalizedEvent[] {
  if (!raw || typeof raw !== "object") return [];
  const msg = raw as VendorRecord;

  switch (msg.type) {
    case "assistant":
      return blocksOf(msg).flatMap(assistantBlock);
    case "user":
      return blocksOf(msg).flatMap(userBlock);
    case "system":
      return msg.subtype === "init"
        ? [{ kind: "status", data: { phase: "init" } }]
        : [{ kind: "status", data: { phase: String(msg.subtype ?? "system") } }];
    case "result":
      return msg.is_error
        ? [{ kind: "error", data: { message: String(msg.result ?? msg.subtype ?? "error") } }]
        : [{ kind: "status", data: { phase: "result", detail: msg.result } }];
    default:
      return [];
  }
}

function blocksOf(msg: VendorRecord): VendorRecord[] {
  const content = msg.message?.content;
  return Array.isArray(content) ? content : [];
}

function assistantBlock(block: VendorRecord): NormalizedEvent[] {
  if (block?.type === "text") return [{ kind: "assistant_text", data: { text: block.text } }];
  if (block?.type === "tool_use")
    return [{ kind: "tool_call", data: { toolCallId: block.id, name: block.name, input: block.input } }];
  return [];
}

function userBlock(block: VendorRecord): NormalizedEvent[] {
  if (block?.type === "tool_result")
    return [{
      kind: "tool_result",
      data: {
        toolCallId: block.tool_use_id,
        output: typeof block.content === "string" ? block.content : JSON.stringify(block.content),
        isError: block.is_error === true,
      },
    }];
  return [];
}
