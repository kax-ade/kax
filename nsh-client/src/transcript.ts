import { extractToolFileTarget } from "./links";
import type {
  PendingApproval,
  PlanStep,
  PlanStepStatus,
  RawSessionEvent,
  SessionOutputItem,
  TranscriptEntry,
} from "./types";
import { formatTurnTimestamp } from "./ui/tokens";

export interface ToolResultDetail {
  text: string;
  isError: boolean;
  exitCode?: number;
}

export interface SessionTranscriptState {
  entries: TranscriptEntry[];
  approvals: PendingApproval[];
  plan: PlanStep[];
  outputs: SessionOutputItem[];
  toolResults: Record<string, ToolResultDetail>;
  activity: string | null;
  lastSeq: number;
}

export interface TranscriptRound {
  id: string;
  index: number;
  label: string;
  ts: string;
  hasError: boolean;
}

export type TranscriptDisplayItem =
  | { kind: "time_divider"; id: string; label: string }
  | { kind: "entry"; id: string; entry: TranscriptEntry; roundIndex?: number }
  | { kind: "tool_run"; id: string; calls: TranscriptEntry[]; results: Record<string, ToolResultDetail> };

export function emptyTranscriptState(): SessionTranscriptState {
  return {
    entries: [],
    approvals: [],
    plan: [],
    outputs: [],
    toolResults: {},
    activity: null,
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

function normalizePlanStatus(raw: unknown): PlanStepStatus {
  const s = asString(raw).toLowerCase();
  if (s === "completed" || s === "done") return "completed";
  if (s === "in_progress" || s === "running" || s === "active") return "in_progress";
  return "pending";
}

function extractPlanSteps(raw: unknown): PlanStep[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PlanStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const content = asString(obj.content) || asString(obj.title) || asString(obj.step);
    if (!content) continue;
    out.push({ content, status: normalizePlanStatus(obj.status) });
  }
  return out.length > 0 ? out : null;
}

function detectFileOperation(toolName: string): "created" | "edited" | "deleted" | null {
  const lower = toolName.toLowerCase();
  if (lower.includes("write") || lower.includes("create")) return "created";
  if (lower.includes("edit") || lower.includes("patch") || lower.includes("replace")) return "edited";
  if (lower.includes("delete") || lower.includes("remove")) return "deleted";
  return null;
}

/**
 * Pure reducer that folds a `session.event` frame into the session's
 * transcript entries, pending approval FIFO queue, live plan checklist,
 * edited file outputs, paired tool results, and activity status.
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
  let plan = prev.plan;
  let outputs = prev.outputs;
  let toolResults = prev.toolResults;
  let activity = prev.activity;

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
        activity = "Thinking...";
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
        activity = isDelta ? "Responding..." : null;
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
        activity = "Thinking...";
      }
      break;
    }

    case "plan":
    case "plan_update":
    case "todo": {
      const parsed = extractPlanSteps(data.entries ?? data.steps ?? data.todos);
      if (parsed) {
        plan = parsed;
      }
      break;
    }

    case "tool_call": {
      const toolName =
        asString(data.tool) || asString(data.name) || asString(data.toolName) || "tool";
      const toolCallId =
        asString(data.id) || asString(data.toolCallId) || asString(data.callId);
      const rawInputObj =
        data.input && typeof data.input === "object"
          ? (data.input as Record<string, unknown>)
          : data.args && typeof data.args === "object"
            ? (data.args as Record<string, unknown>)
            : null;
      const input =
        data.input !== undefined ? formatJsonPreview(data.input) : formatJsonPreview(data.args);
      const target = extractToolFileTarget(data, baseDir);

      // Update live plan if the tool call updates steps/todos
      if (
        rawInputObj &&
        (toolName.toLowerCase().includes("plan") ||
          toolName.toLowerCase().includes("todo") ||
          toolName.toLowerCase().includes("steps"))
      ) {
        const extracted = extractPlanSteps(
          rawInputObj.steps ?? rawInputObj.todos ?? rawInputObj.entries,
        );
        if (extracted) {
          plan = extracted;
        }
      }

      // Track file outputs for SummaryCard's Outputs section
      const fileOp = detectFileOperation(toolName);
      if (fileOp && target?.path) {
        const existingIdx = outputs.findIndex((o) => o.path === target.path);
        const item: SessionOutputItem = {
          path: target.path,
          operation: fileOp,
          line: target.line,
        };
        outputs =
          existingIdx >= 0
            ? outputs.map((o, i) => (i === existingIdx ? item : o))
            : [...outputs, item];
      }

      entries = [
        ...entries,
        {
          id: `tc-${seq}`,
          seq,
          ts,
          kind: "tool_call",
          title: toolName,
          toolName,
          toolCallId: toolCallId || `tc-${seq}`,
          filePath: target?.path,
          fileLine: target?.line,
          text: input || "(no arguments)",
        },
      ];
      activity = `Running ${toolName}...`;
      break;
    }

    case "tool_result": {
      const toolName =
        asString(data.tool) || asString(data.name) || asString(data.toolName) || "result";
      const toolCallId =
        asString(data.toolCallId) || asString(data.callId) || asString(data.id);
      const output =
        asString(data.output) ||
        asString(data.content) ||
        formatJsonPreview(data.result ?? data.data);
      const isError = data.isError === true || data.error === true;
      const exitCode = typeof data.exitCode === "number" ? data.exitCode : undefined;
      const trimmed =
        output.length > 65_536
          ? `${output.slice(0, 65_536)}\n… (truncated)`
          : output || "(empty output)";

      // Pair with the matching tool_call (or most recent unpaired tool_call)
      let pairKey = toolCallId;
      if (!pairKey) {
        for (let i = entries.length - 1; i >= 0; i--) {
          const e = entries[i];
          if (e.kind === "tool_call") {
            const k = e.toolCallId || e.id;
            if (!toolResults[k]) {
              pairKey = k;
              break;
            }
          }
        }
      }
      if (pairKey) {
        toolResults = {
          ...toolResults,
          [pairKey]: { text: trimmed, isError, exitCode },
        };
      }

      entries = [
        ...entries,
        {
          id: `tr-${seq}`,
          seq,
          ts,
          kind: "tool_result",
          title: toolName,
          toolName,
          toolCallId: pairKey || undefined,
          isError,
          text: trimmed,
        },
      ];
      activity = null;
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
      activity = `Waiting for approval (${toolName})`;
      break;
    }

    case "approval_resolved":
    case "permission_withdrawn": {
      const requestId = asString(data.requestId) || asString(data.id);
      if (requestId) {
        approvals = approvals.filter((a) => a.requestId !== requestId);
      }
      if (approvals.length === 0) {
        activity = null;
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
      activity = null;
      break;
    }

    case "turn_complete":
    case "idle":
    case "done": {
      activity = null;
      break;
    }

    case "status": {
      const phase = asString(data.phase).toLowerCase();
      const statusText = extractText(data) || asString(data.status) || phase;
      const lower = statusText.toLowerCase();

      // Match Tauri `convert.ts` & `activity.ts`: internal lifecycle / thinking /
      // metadata phases update the live activity indicator only — never emit raw
      // centered strings like "spawned", "session_metadata", or "thinking" into
      // the conversation transcript.
      if (
        phase === "result" ||
        phase === "idle" ||
        phase === "done" ||
        phase === "exited" ||
        phase === "stopped" ||
        lower.includes("idle") ||
        lower.includes("ready")
      ) {
        activity = null;
      } else if (phase === "thinking" || phase === "thinking_heartbeat") {
        activity = "Thinking...";
      } else if (phase === "responding") {
        activity = "Responding...";
      } else if (
        phase === "spawned" ||
        phase === "session_metadata" ||
        phase === "metadata" ||
        phase === "connected" ||
        phase === "attached" ||
        phase === "usage_update" ||
        phase === "state_update"
      ) {
        // Silent machinery phase — never rendered in transcript
      } else if (statusText) {
        activity = statusText;
      }

      // Only surface genuine error/warning notices if structured prose was sent.
      const level = asString(data.level).toLowerCase();
      const reason = asString(data.reason);
      if ((level === "error" || level === "warn") && reason) {
        entries = [
          ...entries,
          {
            id: `st-${seq}`,
            seq,
            ts,
            kind: level === "error" ? "error" : "status",
            isError: level === "error",
            text: reason,
          },
        ];
      }
      break;
    }

    case "transcript_line": {
      const text = extractText(data);
      if (text) {
        entries = [
          ...entries,
          {
            id: `tl-${seq}`,
            seq,
            ts,
            kind: "assistant",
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
    plan,
    outputs,
    toolResults,
    activity,
    lastSeq: Math.max(prev.lastSeq, seq),
  };
}

/**
 * Transforms raw transcript entries into Kax's 1:1 visual display stream:
 * - Centered time dividers above human turns (`docs/design-system.md`)
 * - Paired tool results folded into their tool_call (not duplicated as noisy raw blocks)
 * - Consecutive tool_calls grouped into a single quiet `tool_run` block
 * - Round index metadata for `RoundNav` dot rail
 */
export function buildTranscriptDisplay(state: SessionTranscriptState): {
  items: TranscriptDisplayItem[];
  rounds: TranscriptRound[];
  roundDisplayIndices: number[];
} {
  const items: TranscriptDisplayItem[] = [];
  const rounds: TranscriptRound[] = [];
  const roundDisplayIndices: number[] = [];
  let pendingTools: TranscriptEntry[] = [];

  // Track which tool call IDs are actually rendered in this transcript so an orphan
  // `tool_result` without a matching `tool_call` is never silently dropped.
  const renderedCallIds = new Set<string>();
  for (const entry of state.entries) {
    if (entry.kind === "tool_call") {
      renderedCallIds.add(entry.toolCallId || entry.id);
    }
  }

  function flushTools() {
    if (pendingTools.length === 0) return;
    items.push({
      kind: "tool_run",
      id: `run-${pendingTools[0].id}-${pendingTools.length}`,
      calls: pendingTools,
      results: state.toolResults,
    });
    pendingTools = [];
  }

  for (const entry of state.entries) {
    if (entry.kind === "tool_call") {
      pendingTools.push(entry);
      continue;
    }
    // Paired tool_results are displayed inside their tool_call card; only hide when the
    // matching call is actually present in `renderedCallIds`.
    if (
      entry.kind === "tool_result" &&
      entry.toolCallId &&
      renderedCallIds.has(entry.toolCallId) &&
      state.toolResults[entry.toolCallId]
    ) {
      if (entry.isError && rounds.length > 0) {
        rounds[rounds.length - 1].hasError = true;
      }
      continue;
    }

    flushTools();

    if (entry.kind === "user") {
      const stamp = formatTurnTimestamp(entry.ts);
      if (stamp) {
        items.push({ kind: "time_divider", id: `td-${entry.id}`, label: stamp });
      }
      const roundIdx = rounds.length;
      rounds.push({
        id: entry.id,
        index: roundIdx,
        label: entry.text.trim().slice(0, 60) || `Round ${roundIdx + 1}`,
        ts: entry.ts,
        hasError: false,
      });
      roundDisplayIndices.push(items.length);
      items.push({ kind: "entry", id: entry.id, entry, roundIndex: roundIdx });
      continue;
    }

    if (entry.kind === "error" && rounds.length > 0) {
      rounds[rounds.length - 1].hasError = true;
    }

    items.push({ kind: "entry", id: entry.id, entry });
  }

  flushTools();
  return { items, rounds, roundDisplayIndices };
}
