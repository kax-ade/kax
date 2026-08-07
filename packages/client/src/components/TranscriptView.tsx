import type { SessionEventMsg } from "@cadre/protocol";

const DETAIL_THRESHOLD = 200;

function lineFor(event: SessionEventMsg): string {
  const { kind, data } = event.event;
  const d = (data ?? {}) as Record<string, unknown>;
  switch (kind) {
    case "assistant_text":
      return String(d.text ?? "");
    case "tool_call":
      return `[tool] ${String(d.name ?? "tool")}`;
    case "tool_result":
      return `[ok] ${String(d.toolCallId ?? "result")}`;
    case "status":
      return `[status] ${String(d.phase ?? "status")}`;
    case "error":
      return `[error] ${String(d.message ?? "error")}`;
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

function isEmptyValue(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === "string") return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

function prettyJson(value: unknown): string | undefined {
  if (isEmptyValue(value)) return undefined;
  const json = JSON.stringify(value, null, 2);
  return typeof json === "string" ? json : undefined;
}

function ToolDetails({ summary, body, open }: { summary: string; body: string; open: boolean }) {
  return (
    <details open={open}>
      <summary className="cursor-pointer break-words">{summary}</summary>
      <pre className="mt-1 whitespace-pre-wrap break-words rounded border border-border bg-muted/30 p-2 font-mono text-xs leading-relaxed">
        {body}
      </pre>
    </details>
  );
}

function ToolEventView({ event }: { event: SessionEventMsg }) {
  const { kind, data } = event.event;
  const d = (data ?? {}) as Record<string, unknown>;

  if (kind === "tool_call") {
    const name = String(d.name ?? "tool");
    const summary = `[tool] ${name}`;
    const input = prettyJson(d.input);
    if (!input) return summary;
    return <ToolDetails summary={summary} body={input} open={input.length <= DETAIL_THRESHOLD} />;
  }

  if (kind === "tool_result") {
    const toolCallId = String(d.toolCallId ?? "result");
    const summary = `[ok] ${toolCallId}`;
    // `output` is the field every adapter emits - claude, codex-app-server, codex-sdk and
    // codex-tail all normalize to it. This read was `d.content`, which no adapter has ever
    // produced, so every real tool result rendered as a bare `[ok] <id>` with its body dropped;
    // only the fixtures looked right, because they were written against the same wrong name.
    const output = d.output;

    if (typeof output === "string") {
      if (output.length === 0) return summary;
      if (output.length <= DETAIL_THRESHOLD) return `[ok] ${output}`;
      return <ToolDetails summary={summary} body={output} open={false} />;
    }

    const json = prettyJson(output);
    if (!json) return summary;
    return <ToolDetails summary={summary} body={json} open={json.length <= DETAIL_THRESHOLD} />;
  }

  return lineFor(event);
}

export function TranscriptView({ events }: { events: SessionEventMsg[] }) {
  return (
    <div className="scrollbar-monaco flex-1 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words p-3 font-mono text-sm leading-relaxed">
      {events.map((e) => (
        <div key={e.seq} className={KIND[e.event.kind] ?? "text-foreground"}>
          {e.event.kind === "tool_call" || e.event.kind === "tool_result" ? <ToolEventView event={e} /> : lineFor(e)}
        </div>
      ))}
    </div>
  );
}
