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
      return String(d.text ?? "");
    default:
      return kind;
  }
}

export function TranscriptView({ events }: { events: SessionEventMsg[] }) {
  return (
    <div className="transcript">
      {events.map((e) => (
        <div key={e.seq} className={`line line-${e.event.kind}`}>
          {lineFor(e)}
        </div>
      ))}
    </div>
  );
}
