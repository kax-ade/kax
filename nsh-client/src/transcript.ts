import { extractToolFileTarget } from "./links";
import type { PendingApproval, RawSessionEvent, TranscriptEntry } from "./types";

export interface SessionTranscriptState {
  entries: TranscriptEntry[];
  approvals: PendingApproval[];
  lastSeq: number;
}

export function emptyTranscriptState(): SessionTranscriptState {
  return {
    entries: [],
    approvals: [],
    lastSeq: 0,
  };
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function formatJsonPreview(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function extractText(data: Record<string, unknown>): string {
  const direct =
    asString(data.text) ||
    asString(data.content) ||
    asString(data.delta) ||
    asString(data.message);
  if (direct) return direct;
  if (Array.isArray(data.content)) {
    return data.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const obj = part as Record<string, unknown>;
          return asString(obj.text) || asString(obj.content);
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Pure reducer that folds a `session.event` frame into the session's
 * transcript entries and pending approval FIFO queue.
 */
export function reduceSessionEvent(
  prev: SessionTranscriptState,
  ev: RawSessionEvent,
  baseDir?: string,
): SessionTranscriptState {
  const seq = typeof ev.seq === "number" ? ev.seq : prev.lastSeq + 1;
  if (seq > 0 && seq <= prev.lastSeq) {
    return prev;
  }

  const ts = ev.ts ?? "";
  const kind = ev.event?.kind ?? "";
  const data = (ev.event?.data ?? {}) as Record<string, unknown>;
  let entries = prev.entries;
  let approvals = prev.approvals;

  switch (kind) {
    case "user_message": {
      const text = extractText(data);
      if (text) {
        entries = [
          ...entries,
          {
            id: `u-${seq}`,
            seq,
            ts,
            kind: "user",
            title: asString(data.userName) || asString(data.userId) || "You",
            text,
          },
        ];
      }
      break;
    }

    case "assistant_text": {
      const chunk = extractText(data);
      if (chunk) {
        const last = entries[entries.length - 1];
        const isDelta = data.delta !== undefined || data.streaming === true;
        if (last && last.kind === "assistant" && (isDelta || data.append === true)) {
          entries = [
            ...entries.slice(0, -1),
            { ...last, seq, ts: ts || last.ts, text: last.text + chunk },
          ];
        } else if (
          last &&
          last.kind === "assistant" &&
          seq === last.seq + 1 &&
          !chunk.startsWith("\n\n#")
        ) {
          entries = [
            ...entries.slice(0, -1),
            { ...last, seq, ts: ts || last.ts, text: last.text + chunk },
          ];
        } else {
          entries = [
            ...entries,
            {
              id: `a-${seq}`,
              seq,
              ts,
              kind: "assistant",
              text: chunk,
            },
          ];
        }
      }
      break;
    }

    case "agent_thought_chunk": {
      const chunk = extractText(data);
      if (chunk) {
        const last = entries[entries.length - 1];
        if (last && last.kind === "thought") {
          entries = [
            ...entries.slice(0, -1),
            { ...last, seq, ts: ts || last.ts, text: last.text + chunk },
          ];
        } else {
          entries = [
            ...entries,
            {
              id: `th-${seq}`,
              seq,
              ts,
              kind: "thought",
              title: "Thinking",
              text: chunk,
            },
          ];
        }
      }
      break;
    }

    case "tool_call": {
      const toolName =
        asString(data.tool) || asString(data.name) || asString(data.toolName) || "tool";
      const toolCallId =
        asString(data.id) || asString(data.toolCallId) || asString(data.callId);
      const input =
        data.input !== undefined ? formatJsonPreview(data.input) : formatJsonPreview(data.args);
      const target = extractToolFileTarget(data, baseDir);
      entries = [
        ...entries,
        {
          id: `tc-${seq}`,
          seq,
          ts,
          kind: "tool_call",
          title: toolName,
          toolName,
          toolCallId: toolCallId || undefined,
          filePath: target?.path,
          fileLine: target?.line,
          text: input || "(no arguments)",
        },
      ];
      break;
    }

    case "tool_result": {
      const toolName =
        asString(data.tool) || asString(data.name) || asString(data.toolName) || "result";
      const output =
        asString(data.output) ||
        asString(data.content) ||
        formatJsonPreview(data.result ?? data.data);
      const isError = data.isError === true || data.error === true;
      entries = [
        ...entries,
        {
          id: `tr-${seq}`,
          seq,
          ts,
          kind: "tool_result",
          title: toolName,
          toolName,
          isError,
          text:
            output.length > 4000
              ? `${output.slice(0, 4000)}\n… (truncated)`
              : output || "(empty output)",
        },
      ];
      break;
    }

    case "subagent": {
      const childId =
        asString(data.sessionId) ||
        asString(data.childSessionId) ||
        asString(data.subagentSessionId);
      const title =
        asString(data.role) || asString(data.title) || asString(data.name) || "Subagent";
      const detail =
        asString(data.prompt) || asString(data.summary) || asString(data.status) || childId;
      if (childId || detail) {
        entries = [
          ...entries,
          {
            id: `sub-${seq}`,
            seq,
            ts,
            kind: "subagent",
            title,
            subagentSessionId: childId || undefined,
            text: detail,
          },
        ];
      }
      break;
    }

    case "permission_request": {
      const requestId = asString(data.requestId) || asString(data.id) || `req-${seq}`;
      const toolName =
        asString(data.tool) || asString(data.toolName) || asString(data.name) || "Action";
      const summary =
        asString(data.description) ||
        asString(data.reason) ||
        asString(data.command) ||
        asString(data.path) ||
        `Approve ${toolName}?`;
      const rawInput = data.input !== undefined ? formatJsonPreview(data.input) : undefined;
      if (!approvals.some((a) => a.requestId === requestId)) {
        approvals = [
          ...approvals,
          {
            requestId,
            sessionId: ev.sessionId,
            toolName,
            summary,
            rawInput,
            ts,
          },
        ];
      }
      break;
    }

    case "approval_resolved":
    case "permission_withdrawn": {
      const requestId = asString(data.requestId) || asString(data.id);
      if (requestId) {
        approvals = approvals.filter((a) => a.requestId !== requestId);
      }
      break;
    }

    case "error": {
      const text = asString(data.message) || asString(data.error) || formatJsonPreview(data);
      if (text) {
        entries = [
          ...entries,
          {
            id: `err-${seq}`,
            seq,
            ts,
            kind: "error",
            title: "Error",
            isError: true,
            text,
          },
        ];
      }
      break;
    }

    case "status":
    case "transcript_line": {
      const text = extractText(data) || asString(data.phase) || asString(data.status);
      if (text) {
        entries = [
          ...entries,
          {
            id: `st-${seq}`,
            seq,
            ts,
            kind: "status",
            text,
          },
        ];
      }
      break;
    }

    default:
      break;
  }

  return {
    entries,
    approvals,
    lastSeq: Math.max(prev.lastSeq, seq),
  };
}
