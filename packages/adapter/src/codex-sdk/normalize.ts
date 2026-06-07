import type { NormalizedEvent } from "../types.js";

/** Maps one @openai/codex-sdk ThreadEvent to zero or more normalized events. Pure. */
export function normalizeCodexSdk(raw: unknown): NormalizedEvent[] {
  if (!raw || typeof raw !== "object") return [];
  const ev = raw as Record<string, any>;

  switch (ev.type) {
    case "thread.started":
      return [{ kind: "status", data: { phase: "thread.started" } }];
    case "turn.completed":
      return [{ kind: "status", data: { phase: "turn.completed", detail: ev.usage } }];
    case "turn.failed":
      return [{ kind: "error", data: { message: messageOf(ev.error) } }];
    case "item.started":
      return itemStarted(ev.item);
    case "item.completed":
      return itemCompleted(ev.item);
    default:
      return [];
  }
}

function itemStarted(item: any): NormalizedEvent[] {
  if (!item || typeof item !== "object") return [];
  if (item.type === "agent_message") return [];
  if (isCommand(item.type))
    return [{ kind: "tool_call", data: { toolCallId: item.id, name: item.type, input: { command: item.command } } }];
  return [];
}

function itemCompleted(item: any): NormalizedEvent[] {
  if (!item || typeof item !== "object") return [];
  if (item.type === "agent_message") return [{ kind: "assistant_text", data: { text: item.text } }];
  if (item.type === "error") return [{ kind: "error", data: { message: messageOf(item) } }];
  if (isCommand(item.type))
    return [{
      kind: "tool_result",
      data: {
        toolCallId: item.id,
        output: String(item.aggregated_output ?? ""),
        isError: typeof item.exit_code === "number" ? item.exit_code !== 0 : false,
      },
    }];
  return [];
}

function isCommand(type: unknown): boolean {
  return type === "command_execution" || type === "file_change";
}

function messageOf(x: any): string {
  if (x && typeof x === "object" && typeof x.message === "string") return x.message;
  return String(x ?? "error");
}
