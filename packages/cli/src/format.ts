import type { SessionEventMsg } from "@cadre/protocol";

export function formatEvent(event: SessionEventMsg): string {
  const { kind, data } = event.event;
  const d = (data ?? {}) as Record<string, unknown>;
  switch (kind) {
    case "assistant_text":
      return String(d.text ?? "");
    case "tool_call":
      return `⚙ ${String(d.name ?? "tool")}`;
    case "tool_result":
      return `✓ ${String(d.toolCallId ?? "")}`;
    case "permission_request":
      return `? ${String(d.tool ?? "permission")}`;
    case "permission_withdrawn":
      return `↩ ${String(d.requestId ?? "")} withdrawn: ${String(d.reason ?? "it can no longer be answered")}`;
    case "status":
      return `· ${String(d.phase ?? "status")}`;
    case "error":
      return `✖ ${String(d.message ?? "error")}`;
    case "transcript_line":
      return String(d.text ?? "");
    default:
      return `· ${kind}`;
  }
}
