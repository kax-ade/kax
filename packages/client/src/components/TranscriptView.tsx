import type { SessionEventMsg } from "@cadre/protocol";

function lineFor(event: SessionEventMsg): string {
  const { kind, data } = event.event;
  const d = (data ?? {}) as Record<string, unknown>;
  switch (kind) {
    case "assistant_text":
      return String(d.text ?? "");
    case "tool_call":
      return `⚙ ${String(d.name ?? "tool")}`;
    case "tool_result":
      return `✓ ${String(d.toolCallId ?? "result")}`;
    case "status":
      return `· ${String(d.phase ?? "status")}`;
    case "error":
      return `✖ ${String(d.message ?? "error")}`;
    case "transcript_line":
      return String(d.text ?? d.raw ?? "");
    case "user_message":
      return `${String(d.name ?? d.userId ?? "?")}: ${String(d.text ?? "")}`;
    case "approval_resolved":
      return `${String(d.name ?? d.userId ?? "?")} ${d.decision === "allow" ? "approved" : "denied"}: ${String(d.requestId ?? "")}`;
    default:
      return kind;
  }
}

const KIND: Record<string, string> = {
  error: "text-destructive",
  status: "text-muted-foreground",
  tool_call: "text-muted-foreground",
  tool_result: "text-ok",
  user_message: "text-primary",
  approval_resolved: "text-ok",
};

export function TranscriptView({ events }: { events: SessionEventMsg[] }) {
  return (
    <div className="scrollbar-monaco flex-1 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words p-3 font-mono text-sm leading-relaxed">
      {events.map((e) => (
        <div key={e.seq} className={KIND[e.event.kind] ?? "text-foreground"}>
          {lineFor(e)}
        </div>
      ))}
    </div>
  );
}
