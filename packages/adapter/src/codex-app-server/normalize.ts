import type { NormalizedEvent } from "../types.js";

/** Maps one app-server ServerNotification (method + params) to normalized events. Pure. */
export function normalizeAppServerNotification(method: string, params: unknown): NormalizedEvent[] {
  const p = (params ?? {}) as Record<string, any>;
  switch (method) {
    case "item/agentMessage/delta":
      // Streaming token deltas are dropped; the full message is emitted once on
      // item/completed (the GUI renders each event as a separate transcript line).
      return [];
    case "turn/started":
    case "thread/started":
      return [{ kind: "status", data: { phase: method } }];
    case "turn/completed":
      return [{ kind: "status", data: { phase: method, detail: p } }];
    case "turn/failed":
      return [{ kind: "error", data: { message: messageOf(p.error ?? p) } }];
    case "error":
      return [{ kind: "error", data: { message: messageOf(p) } }];
    case "item/started":
      return itemStarted(p.item);
    case "item/completed":
      return itemCompleted(p.item);
    default:
      return [];
  }
}

function itemStarted(item: any): NormalizedEvent[] {
  if (!item || typeof item !== "object") return [];
  if (item.type === "commandExecution")
    return [{ kind: "tool_call", data: { toolCallId: item.id, name: item.type, input: { command: item.command } } }];
  return [];
}

function itemCompleted(item: any): NormalizedEvent[] {
  if (!item || typeof item !== "object") return [];
  if (item.type === "agentMessage") return [{ kind: "assistant_text", data: { text: String(item.text ?? "") } }];
  if (item.type === "commandExecution")
    return [{
      kind: "tool_result",
      data: { toolCallId: item.id, output: String(item.aggregatedOutput ?? ""), isError: typeof item.exitCode === "number" ? item.exitCode !== 0 : false },
    }];
  return [];
}

function messageOf(x: any): string {
  if (x && typeof x === "object" && typeof x.message === "string") return x.message;
  return String(x ?? "error");
}
