import type { SessionEventMsg } from "@cadre/protocol";
import { extractAntigravityBackgroundTaskId, parseAntigravityCommandExit } from "./tool-kind.js";

/** Final outcome folded from a later Antigravity `SYSTEM_MESSAGE` onto its originating `run_command`. */
export interface AntigravityTaskResult {
  output: string;
  isError: boolean;
  exitCode?: number;
  durationMs?: number;
  completedTs?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Parse Go-style duration strings emitted by Antigravity background tasks (`1m7s`, `14s`, `500ms`,
 * `1h2m3s`, `1.25s`) into milliseconds.
 */
export function parseAntigravityDuration(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/u.exec(trimmed);
  if (!match || (match[1] === undefined && match[2] === undefined && match[3] === undefined && match[4] === undefined)) {
    return undefined;
  }
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = match[2] ? Number(match[2]) : 0;
  const seconds = match[3] ? Number(match[3]) : 0;
  const millis = match[4] ? Number(match[4]) : 0;
  const total = Math.round(((hours * 60 + minutes) * 60 + seconds) * 1000 + millis);
  return Number.isFinite(total) && total >= 0 ? total : undefined;
}

function stripLeadingDuration(raw: string): { rest: string; durationMs?: number } {
  const nl = raw.indexOf("\n");
  const first = (nl === -1 ? raw : raw.slice(0, nl)).replace(/\r$/u, "");
  if (!first.startsWith("Duration: ")) return { rest: raw };
  const durationMs = parseAntigravityDuration(first.slice("Duration: ".length));
  if (durationMs === undefined) return { rest: raw };
  return { rest: nl === -1 ? "" : raw.slice(nl + 1), durationMs };
}

type ParsedTaskMessage = {
  taskId: string;
  outcome: "finished" | "was canceled";
  body: string;
  timestamp?: string;
};

const OPEN_TAG_RE = /^<SYSTEM_MESSAGE>\r?\n/mu;
const CLOSE_TAG_RE = /\r?\n<\/SYSTEM_MESSAGE>\s*$/u;
const TASK_HEADER_RE = /^\[Message\]\s+timestamp=(\S+)\s+sender=(\S+)\s+priority=\S+\s+content=Task id "([^"]+)" (finished|was canceled) with result:(?:\r?\n|$)/u;

function extractTaskMessage(detail: string): ParsedTaskMessage | undefined {
  let inner = detail;
  const open = OPEN_TAG_RE.exec(detail);
  if (open) {
    const afterOpen = detail.slice(open.index + open[0].length);
    const close = CLOSE_TAG_RE.exec(afterOpen);
    inner = close ? afterOpen.slice(0, close.index) : afterOpen;
  }
  const header = TASK_HEADER_RE.exec(inner);
  if (!header) return undefined;
  const timestamp = header[1]!;
  const sender = header[2]!;
  const taskId = header[3]!;
  const outcome = header[4] as "finished" | "was canceled";
  // Require sender === taskId so a subagent message quoting a task completion cannot spoof one.
  if (sender !== taskId) return undefined;
  return {
    taskId,
    outcome,
    body: inner.slice(header[0].length),
    timestamp,
  };
}

function parseTaskCompletionBody(
  outcome: "finished" | "was canceled",
  body: string,
  messageTs: string | undefined,
  eventTs: string,
): AntigravityTaskResult {
  const withoutLog = body
    .replace(/\r?\nLog: file:\/\/\/[^\r\n]+\s*$/u, "")
    .replace(/^Log: file:\/\/\/[^\r\n]+\s*$/u, "");
  const completedTs = messageTs !== undefined && Number.isFinite(Date.parse(messageTs)) ? messageTs : eventTs;

  if (outcome === "was canceled") {
    const { rest, durationMs } = stripLeadingDuration(withoutLog);
    return {
      output: rest.trim(),
      isError: true,
      ...(durationMs !== undefined ? { durationMs } : {}),
      completedTs,
    };
  }

  const { rest, durationMs: topDuration } = stripLeadingDuration(withoutLog);
  const direct = parseAntigravityCommandExit(rest);
  if (direct) {
    return {
      output: direct.output,
      exitCode: direct.exitCode,
      isError: direct.exitCode !== 0,
      ...(topDuration !== undefined ? { durationMs: topDuration } : {}),
      completedTs,
    };
  }

  if (rest.startsWith("The tool's output was truncated due to being too long.")) {
    const marker = "Here is a preview with the middle of the output truncated:";
    const idx = rest.indexOf(marker);
    if (idx !== -1) {
      const afterMarker = rest.slice(idx + marker.length).replace(/^\r?\n/u, "");
      const { rest: afterDur, durationMs: nestedDuration } = stripLeadingDuration(afterMarker);
      const nested = parseAntigravityCommandExit(afterDur);
      if (nested) {
        const prefix = rest.slice(0, idx + marker.length);
        const durationMs = topDuration ?? nestedDuration;
        return {
          output: nested.output.length > 0 ? `${prefix}\n${nested.output}` : prefix,
          exitCode: nested.exitCode,
          isError: nested.exitCode !== 0,
          ...(durationMs !== undefined ? { durationMs } : {}),
          completedTs,
        };
      }
    }
  }

  return {
    output: rest,
    isError: false,
    ...(topDuration !== undefined ? { durationMs: topDuration } : {}),
    completedTs,
  };
}

/**
 * Fold Antigravity background `run_command` completion/cancellation `SYSTEM_MESSAGE` payloads
 * back onto the originating `run_command` tool result without rewriting the stored transcript.
 *
 * Returns a map from the originating `tool_result` event index to its final parsed outcome.
 */
export function planAntigravityTaskResults(
  events: readonly SessionEventMsg[],
): ReadonlyMap<number, AntigravityTaskResult> {
  const callCounts = new Map<string, number>();
  const resultCounts = new Map<string, number>();
  const runCommandCallIds = new Set<string>();
  for (const { event } of events) {
    const data = record(event.data);
    const id = data?.toolCallId;
    if (typeof id !== "string") continue;
    if (event.kind === "tool_call") {
      callCounts.set(id, (callCounts.get(id) ?? 0) + 1);
      if (data?.name === "run_command") runCommandCallIds.add(id);
    } else if (event.kind === "tool_result") {
      resultCounts.set(id, (resultCounts.get(id) ?? 0) + 1);
    }
  }

  if (runCommandCallIds.size === 0) return new Map();

  const activeTasks = new Map<string, number>();
  const results = new Map<number, AntigravityTaskResult>();

  for (let index = 0; index < events.length; index += 1) {
    const msg = events[index]!;
    const { event } = msg;
    const data = record(event.data);
    if (!data) continue;

    if (event.kind === "tool_result") {
      const id = data.toolCallId;
      if (
        typeof id !== "string"
        || !runCommandCallIds.has(id)
        || callCounts.get(id) !== 1
        || resultCounts.get(id) !== 1
      ) continue;
      if (data.exitCode !== undefined || data.isError === true || typeof data.output !== "string") continue;
      const taskId = extractAntigravityBackgroundTaskId(data.output);
      if (taskId !== undefined) activeTasks.set(taskId, index);
    } else if (
      event.kind === "status"
      && data.phase === "system_message"
      && typeof data.detail === "string"
      && activeTasks.size > 0
    ) {
      const parsed = extractTaskMessage(data.detail);
      if (!parsed) continue;
      const resultIndex = activeTasks.get(parsed.taskId);
      if (resultIndex === undefined) continue;
      activeTasks.delete(parsed.taskId);
      results.set(resultIndex, parseTaskCompletionBody(parsed.outcome, parsed.body, parsed.timestamp, msg.ts));
    }
  }

  return results;
}
