import { responseIdentities, type ResponseIdentity } from "../../packages/client/src/components/transcript/responseIdentity";
import { LocalDaemon } from "kax-native";
import { codexTitleText } from "../../packages/client/src/components/codex-title";
import { extractToolFileTarget } from "./links";
import { mirrorMetadata } from "../../packages/client/src/components/transcript/mirrorMetadata";
import { planAgentRun, SUMMARY_ANSWER_LIMIT, SUMMARY_PROMPT_LIMIT, summaryText } from "../../packages/client/src/components/transcript/rounds";
import { imagesOfParts, type TurnImage } from "../../packages/client/src/components/transcript/turnImages";
import { MentionRef } from "../../packages/protocol/src/mentions";
import { mcpStatusOf, type McpStatus } from "../../packages/client/src/components/transcript/mcp";
import type {
  PendingApproval,
  PlanStep,
  PlanStepStatus,
  RawSessionEvent,
  SessionSummary,
  SessionOutputItem,
  TranscriptEntry,
} from "./types";
import { DEFAULT_LOG_LEVEL, type LogLevel } from "../../packages/client/src/components/transcript/levels";
import { attachmentsOf, DATA_PART, TIME_DIVIDER_GAP_MS, eventsToMessages, turnOrigin, type KaxLogData, type KaxRoundSpan, type KaxSentPayload } from "../../packages/client/src/components/transcript/convert";
import { lifecycleKnown, sessionActivity } from "../../packages/client/src/components/transcript/activity";
import { runningPlan } from "../../packages/client/src/components/transcript/board";
import { screenInUse } from "../../packages/client/src/components/transcript/screen-in-use";
import { sessionBoard, sessionOutputs, summarySubagents, type SummaryChild } from "../../packages/client/src/components/summary/summaryModel";
import { joinSessionSubagents } from "../../packages/client/src/components/transcript/sessionAgents";
import { automationOf, type LoopRow } from "../../packages/client/src/components/transcript/automation";
import { isSubagentEvent } from "../../packages/client/src/store/subagents";
import { sessionEdits, type TurnEdits } from "../../packages/client/src/diff/fileEdits";
import { contextUsageOf } from "../../packages/client/src/components/transcript/longConversation";
import { backgroundAgents, type BackgroundAgents } from "../../packages/client/src/components/transcript/waiting-agents";
import { backgroundTasks, type BackgroundTask } from "../../packages/client/src/components/transcript/background-tasks";
import { DEFAULT_STALL_MINUTES } from "../../packages/client/src/components/transcript/stallTiming";
import { SubagentData } from "../../packages/protocol/src/events";

type WireEvent = Parameters<typeof eventsToMessages>[0][number];
interface EventNode { event: WireEvent; previous?: EventNode }

const endPhases = new Set([
  "result", "idle", "ready", "done", "exited", "stopped", "turn_duration",
  "away_summary", "task_complete", "turn_complete", "turn_aborted", "turn/completed",
]);

export interface ToolResultDetail {
  raw?:unknown;
  batch?: "combined" | "shared";
  text: string;
  isError: boolean;
  exitCode?: number;
  durationMs?: number;
}

// Match session-list.ts without walking the replay again on every stream update.
// The vendor may be unknown until the roster arrives.
function promptTitle(raw?:string) {
  const text=raw?.replace(/\s+/g," ").trim();
  if (!text) return;
  return text.length>64?text.slice(0,63)+"…":text;
}

export interface SessionTranscriptState {
  firstPrompt?:string;
  firstCodexPrompt?:string;
  loop?: LoopRow;
  mcp?: McpStatus;
  reports?: Map<string,WireEvent>;
  summaryReports?: Map<string,WireEvent>;
  agents?: BackgroundAgents;
  liveEventAt?: number;
  promptEvents?: WireEvent[];
  inboxPlan?: WireEvent;
  history?: EventNode;
  taskCache?: {rows?:BackgroundTask[];minutes?:number};
  editCache?: { value?: ReturnType<typeof sessionEdits>; outputs?: ReturnType<typeof sessionOutputs> };
  entries: TranscriptEntry[];
  approvals: PendingApproval[];
  plan: PlanStep[];
  outputs: SessionOutputItem[];
  toolResults: Record<string, ToolResultDetail>;
  activity: string | null;
  /** Latest lifecycle edge, independent of short-lived tool and text activity. */
  providerWorking?: boolean;
  /** Invalidates temporary work disclosure even when this chat is off screen. */
  completionRevision?: number;
  lastSeq: number;
}

export interface TranscriptRound {
  id: string;
  index: number;
  label: string;
  prompt?: string;
  answer?: string;
  ts: string;
  endedAt?:string;
  hasError: boolean;
}

export type TranscriptDisplayItem =
  | {kind:"history";id:string;preview:import("./roundIndex").Preview;part:"prompt"|"header"|"answer"}
  | { kind:"activity"; id:string }
  | { kind: "time_divider"; id: string; at: string }
  | { kind: "waiting"; id: string; agents: BackgroundAgents }
  | { kind: "tasks"; id: string; tasks: BackgroundTask[] }
  | { kind: "screen"; id: string; tool: string }
  | { kind: "turn_edits"; id: string; turn: TurnEdits; anchor: TranscriptEntry }
  | { kind:"turn_images"; id:string; images:TurnImage[] }
  | { kind: "response"; id: string; anchor: TranscriptEntry; span?: KaxRoundSpan; outcome?: KaxRoundSpan["outcome"]; identity?: ResponseIdentity; end?: string; latest: boolean; collapsible: boolean; expanded: boolean }
  | { kind: "entry"; id: string; entry: TranscriptEntry; roundIndex?: number; sent?:KaxSentPayload }
  | { kind: "tool_run"; id: string; turn: "running" | "unsettled" | "settled"; latest: boolean; calls: TranscriptEntry[]; results: Record<string, ToolResultDetail> };

// Preserve settled part identity so the shared image extractor can reuse parsed blocks.
const imageParts=new WeakMap<object,{toolCallId:string;result:unknown;type:string;toolName?:string;argsText:string;providerMetadata?:unknown}>();
function imagePart(call:TranscriptEntry,result:ToolResultDetail) {
  const key=call.disclosureKey ?? call;
  const cached=imageParts.get(key);
  const value=result.raw ?? result.text;
  if (cached && cached.toolCallId===(call.toolCallId || call.id) && cached.result===value &&
      cached.toolName===(call.toolName || call.title) && cached.argsText===call.text &&
      cached.providerMetadata===call.providerMetadata) return cached;
  const part={type:"tool-call",toolName:call.toolName || call.title,toolCallId:call.toolCallId || call.id,
    argsText:call.text,result:value,providerMetadata:call.providerMetadata};
  imageParts.set(key,part);
  return part;
}

// Keep the lightbox mounted across streamed text and completion events.
const galleries=new WeakMap<object,Extract<TranscriptDisplayItem,{kind:"turn_images"}>>();
function gallery(anchor:TranscriptEntry,images:TurnImage[]) {
  const key=anchor.disclosureKey ?? anchor;
  const prior=galleries.get(key);
  if (prior && prior.images.length===images.length && images.every((image,i)=>{
    const old=prior.images[i];
    return image.key===old.key && image.name===old.name && image.mime===old.mime && (image.kind==="inline"
      ? old.kind==="inline" && image.base64===old.base64
      : old.kind==="file" && image.path===old.path);
  })) return prior;
  const row={kind:"turn_images" as const,id:"turn-"+anchor.id,images};
  galleries.set(key,row);
  return row;
}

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

// Mirror Tauri's isWitness: replay may assign a new sequence to old records.
export function liveTimestamp(owner: SessionSummary | undefined, ev: RawSessionEvent) {
  if (!owner || ev.seq <= owner.lastSeq || !ev.ts) return 0;
  return owner.state === "alive" || (owner.state === "occupied" && ev.vendorTimestamp === true)
    ? Date.parse(ev.ts) || 0 : 0;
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
  const wire = { ...ev, ts } as WireEvent;
  // A progress snapshot describes a child but belongs on the parent's waiting
  // strip. It must never enter the parent's messages or disturb event indices.
  if (wire.event.kind === "subagent" && isSubagentEvent(wire)) {
    const parsed = SubagentData.safeParse(wire.event.data);
    const lastSeq = Math.max(prev.lastSeq, seq);
    if (!parsed.success || seq < 0 || (seq===0 && prev.summaryReports?.has(parsed.data.subagentId))) {
      return {...prev,lastSeq};
    }
    const reports = new Map(prev.reports);
    const summaryReports = new Map(prev.summaryReports);
    if (!parsed.data.ambient) summaryReports.set(parsed.data.subagentId,wire);
    else summaryReports.delete(parsed.data.subagentId);
    if (parsed.data.background && !parsed.data.ambient) reports.set(parsed.data.subagentId,wire);
    else reports.delete(parsed.data.subagentId);
    return {...prev,lastSeq,reports,summaryReports,agents:backgroundAgents([...reports.values()])};
  }
  if (isSubagentEvent(wire)) return { ...prev, lastSeq: Math.max(prev.lastSeq, seq) };
  const kind = ev.event?.kind ?? "";
  // Sequence zero can be the first lifecycle record, or a replay after reconnect.
  if (kind==="state_update" && seq===0 && (prev.lastSeq>0 || prev.providerWorking!==undefined)) return prev;
  const data = (ev.event?.data ?? {}) as Record<string, unknown>;
  let entries = prev.entries;
  let approvals = prev.approvals;
  let plan = prev.plan;
  let outputs = prev.outputs;
  let toolResults = prev.toolResults;
  let activity = prev.activity;
  let {firstPrompt,firstCodexPrompt}=prev;

  switch (kind) {
    case "user_message": {
      // The shared converter places a steer where the agent read it. It
      // doesn't open a round or create a second history dot.
      if(data.steer===true)break;
      if (typeof data.text==="string") {
        firstPrompt ||= promptTitle(data.text);
        firstCodexPrompt ||= promptTitle(codexTitleText(data.text));
      }
      const text = extractText(data);
      const attachments=attachmentsOf(data);
      if (text || attachments) {
        const mentions = Array.isArray(data.mentions) ? data.mentions.flatMap(raw=>{
          const parsed = MentionRef.safeParse(raw);
          return parsed.success?[parsed.data]:[];
        }) : [];
        entries = [
          ...entries,
          {
            id: `u-${seq}`,
            branchPoint: ev.seq === undefined ? undefined : {space:"live",seq,side:"user"},
            seq,
            ts,
            kind: "user",
            providerMetadata:attachments?{kax:{attachments}}:undefined,
            authorId: asString(data.userId) || undefined,
            title: asString(data.name) || asString(data.userName) || undefined,
            ...turnOrigin(data),
            mentions: mentions.length ? mentions : undefined,
            text,
          },
        ];
        if (!mentions.length) activity = "Thinking...";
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
              branchPoint: ev.seq === undefined ? undefined : {space:"live",seq,side:"assistant"},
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
          [pairKey]: { text: trimmed, raw:data.output ?? data.content ?? data.result ?? data.data, isError, exitCode,
            durationMs: typeof data.durationMs === "number" ? data.durationMs : undefined },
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
      // Only lifecycle signals can start the live indicator. Metadata such as
      // thread_settings_applied is often replayed *after* a completed turn.
      const reported = asString(data.status).toLowerCase();
      const status = endPhases.has(reported) ? reported : phase || reported;
      if (endPhases.has(status)) activity = null;
      switch (status) {
        case "thinking": case "thinking_heartbeat": case "thinking_tokens":
        case "task_started": case "turn/started":
          activity = "Thinking...";
          break;
        case "responding":
          activity = "Responding...";
          break;
      }

      // Status and raw transcript lines are projected from the wire history
      // at display time. They must never contribute to a model's answer.
      break;
    }

    default:
      break;
  }

  return {
    firstPrompt,firstCodexPrompt,
    history: { event: wire, previous: prev.history },
    inboxPlan: typeof data.subagentId==="string"?prev.inboxPlan:
      kind==="user_message" || kind==="binding_changed"?undefined:
      kind==="plan" && Array.isArray(data.entries)?wire:prev.inboxPlan,
    completionRevision: (kind==="state_update" && data.state==="idle") ||
      (kind==="status" && lifecycleKnown([wire])) ? (prev.completionRevision??0)+1 : prev.completionRevision,
    providerWorking: kind==="state_update"?sessionActivity([wire]).kind==="running":prev.providerWorking,
    // Zero is both a valid first sequence and our empty watermark. A replay
    // of it must not revive controls on a loop that has since been cleared.
    loop: kind === "loop" && (seq > prev.lastSeq || (seq === 0 && !prev.loop))
      ? automationOf([wire]).loop ?? prev.loop : prev.loop,
    taskCache: kind==="tool_result" || kind==="user_message" || kind==="status" ? {} : prev.taskCache,
    mcp: kind === "mcp_status" && (prev.mcp?.seq ?? -1) < wire.seq ? mcpStatusOf([wire]) ?? prev.mcp : prev.mcp,
    reports: kind === "status" && data.phase === "exited" ? undefined : prev.reports,
    summaryReports: prev.summaryReports,
    agents: kind === "status" && data.phase === "exited" ? undefined : prev.agents,
    // Retain a single lazy result while text and activity stream. Even non-edit
    // tool calls can change the ID assigned to the next edit.
    editCache: kind === "tool_call" || kind === "tool_result" || kind === "user_message"
      ? {} : prev.editCache,
    promptEvents: ["permission_request","permission_withdrawn","approval_resolved","agent_question","question_answered"].includes(kind)
      ? [...(prev.promptEvents ?? []),wire] : prev.promptEvents,
    entries,
    approvals,
    plan,
    outputs,
    toolResults,
    activity,
    lastSeq: Math.max(prev.lastSeq, seq),
  };
}

// Only offer Rust uninterrupted batches that actually made it through the
// shared projection. Cache completed cells across streaming display updates.
const helperCache=new WeakMap<WireEvent,{frames:WireEvent[];repeated:boolean}>();
function repeatedHelpers(events:WireEvent[],entries:TranscriptEntry[],results:Record<string,ToolResultDetail>) {
  const visible=new Map(entries.filter(e=>e.kind==="tool_call").map(e=>[e.seq,e.toolCallId]));
  const hidden=new Set<number>();
  let start=-1;
  let cell:string|undefined;
  const projected=new Map<string,string>();
  for (let i=0;i<events.length;i++) {
    const frame=events[i];
    const {kind,data}=frame.event;
    const {name,toolCallId:id,output}=(data ?? {}) as {name?:string;toolCallId?:string;output?:unknown};
    const key=kind==="tool_call"?visible.get(frame.seq):undefined;
    if (key && id && (name==="exec" || name==="functions.exec")) {
      start=i;
      cell=id;
      projected.clear();
      projected.set(id,key);
      continue;
    }
    if (start<0) continue;
    const at=i-start;
    if (at<=128 && key && id && name==="commandExecution" && !projected.has(id)) {
      projected.set(id,key);
      continue;
    }
    // The shared projection can rename reused wire IDs. Verify the exact
    // displayed result even on cache hits, independently of completion order.
    const resultKey=id && projected.get(id);
    const displayed=resultKey?results[resultKey]:undefined;
    if (at>129 || kind!=="tool_result" || name!==undefined || !displayed ||
        displayed.isError || displayed.raw!==output) {
      start=-1;
      continue;
    }
    if (id!==cell) continue;
    if (at>=3 && at%2===1) {
      let cached=helperCache.get(frame);
      if (!cached || cached.frames.length!==at+1 || !cached.frames.every((f,n)=>f===events[start+n])) {
        const frames=events.slice(start,i+1);
        cached={frames,repeated:LocalDaemon.repeatedHelper(JSON.stringify(frames.map(f=>f.event.data)))};
        helperCache.set(frame,cached);
      }
      if (cached.repeated) hidden.add(events[start].seq);
    }
    start=-1;
  }
  return hidden;
}

// Summary pages and hydrated entry-only snapshots lack the wire events
// needed by eventsToMessages. Measure from the last dated, nonempty prompt.
export function promptClock() {
  let previous:number|undefined;
  return (ts:string,text:string)=>{
    const at=Date.parse(ts);
    if (!text.trim() || !Number.isFinite(at)) return undefined;
    const separate=previous!==undefined && (at-previous>TIME_DIVIDER_GAP_MS ||
      new Date(at).toDateString()!==new Date(previous).toDateString());
    previous=at;
    return separate;
  };
}

// Use the same wire-to-tool projection as the Tauri client. A single displayed
// call can span several wire events (native commands, polls, and task results).
// Keep the native prompt/markdown rows and their stable disclosure identities.
function projectRows(state: SessionTranscriptState, roundEnds: string[], events: WireEvent[], level:LogLevel) {
  const sentInputs=new Map<number,KaxSentPayload>();
  const spans=new Map<number,KaxRoundSpan>();
  const dividers=new Set<number>();
  if (!state.history) {
    const separate=promptClock();
    for(const row of state.entries) {
      if(row.kind==="user" && separate(row.ts,row.text)) dividers.add(row.seq);
    }
    return {entries:state.entries,toolResults:state.toolResults,sentInputs,spans,dividers};
  }
  let round = -1;
  for (const { event, ts } of events) {
    const data=(event.data ?? {}) as Record<string, unknown>;
    if (event.kind === "user_message" && data.steer!==true && (extractText(data) || attachmentsOf(data))) {
      round++;
      continue;
    }
    if (!ts || round < 0) continue;
    const phase = (event.data as { phase?: string } | undefined)?.phase;
    if (event.kind === "status" && phase !== "codex_command_completed" && !endPhases.has(phase ?? "")) continue;
    if (["status", "assistant_text", "agent_thought_chunk", "tool_call", "tool_result", "error", "turn_complete", "done"].includes(event.kind)) {
      roundEnds[round] = ts;
    }
  }
  const sources = new Map(state.entries.map(entry => [entry.seq, entry]));
  const entries = state.entries.filter(entry => entry.kind !== "tool_call" && entry.kind !== "tool_result");
  const toolResults: Record<string, ToolResultDetail> = Object.create(null);
  const frames = new Map(events.map(event => [event.seq, event]));
  for (const message of eventsToMessages(events, "native",level)) {
    if (message.role==="user" && message.id) {
      // The shared projection owns the Debug/Trace gate. Never add its
      // diagnostic text to the source prompt, search, copy or rewind.
      const sent=message.metadata?.custom?.["sent"] as KaxSentPayload|undefined;
      const seq=Number(message.id.split(":")[1]);
      if(sent)sentInputs.set(seq,sent);
      const span=message.metadata?.custom?.["round"] as KaxRoundSpan|undefined;
      if(span)spans.set(seq,span);
      continue;
    }
    if (message.role === "tool") {
      toolResults[message.toolCallId] = {
        text: formatJsonPreview(message.result), raw:message.result, isError: message.isError === true,
      };
      continue;
    }
    if (message.role !== "assistant" || !Array.isArray(message.content) || !message.id) continue;
    // Divider ids use kax-time:<session>:<prompt seq>. The shared converter
    // owns the gap, day-boundary, steer and invalid-time rules.
    if (message.content.some(part=>part.type===DATA_PART.timeDivider)) {
      dividers.add(Number(message.id.split(":").at(-1)));
      continue;
    }
    const seq = Number(message.id.split(":")[1]);
    const event = frames.get(seq);
    if (!event) continue;
    const source = sources.get(seq);
    for (const part of message.content) {
      if (part.type===DATA_PART.log) {
        const log=part.data as KaxLogData;
        // The native error entry also carries vendor-specific diagnostics.
        if(log.kind!=="error")entries.push({
          seq,ts:event.ts,id:"log-"+message.id,kind:log.level==="error"?"error":"status",
          text:log.note??log.phase??"",log,disclosureKey:event,
        });
        continue;
      }
      if (part.type !== "tool-call") continue;
      if (source?.kind === "tool_result") {
        entries.push({...source,text:part.result===undefined?source.text:formatJsonPreview(part.result),
          providerMetadata:part.providerMetadata,disclosureKey:event});
        continue;
      }
      const key = part.toolCallId;
      const meta = part.providerMetadata?.kax;
      entries.push({
        ...source, seq, ts: event.ts, id: `tc-${seq}`, kind: "tool_call",
        toolName: part.toolName, text: part.argsText ?? "", toolCallId: key,
        providerMetadata: part.providerMetadata, disclosureKey: event,
      });
      if (part.result !== undefined) {
        toolResults[key] = {
          text: formatJsonPreview(part.result), raw:part.result, isError: part.isError === true,
          exitCode: typeof meta?.exitCode === "number" ? meta.exitCode : undefined,
          durationMs: typeof meta?.durationMs === "number" ? meta.durationMs : undefined,
        };
      }
    }
  }
  entries.sort((a, b) => a.seq - b.seq);
  const repeated=repeatedHelpers(events,entries,toolResults);
  return {entries:repeated.size?entries.filter(e=>!repeated.has(e.seq)):entries,toolResults,sentInputs,spans,dividers};
}

/**
 * Transforms raw transcript entries into Kax's 1:1 visual display stream:
 * - Centered time dividers above human turns (`docs/design-system.md`)
 * - Paired tool results folded into their tool_call (not duplicated as noisy raw blocks)
 * - Consecutive tool_calls grouped into a single quiet `tool_run` block
 * - Round index metadata for `RoundNav` dot rail
 */
export function buildTranscriptDisplay(state: SessionTranscriptState, expanded?: {has(prompt:TranscriptEntry, active:boolean):boolean},
  session?: SessionSummary|null, stallMinutes=DEFAULT_STALL_MINUTES,level:LogLevel=DEFAULT_LOG_LEVEL) {
  const items: TranscriptDisplayItem[] = [];
  const rounds: TranscriptRound[] = [];
  const roundDisplayIndices: number[] = [];
  const roundEnds: string[] = [];
  const events: WireEvent[] = [];
  for (let node: EventNode | undefined = state.history; node; node = node.previous) events.push(node.event);
  events.reverse();
  const recorded = mirrorMetadata(events);
  const cache = state.editCache ?? {};
  const usage = contextUsageOf(events);
  const board = () => sessionBoard(events);
  const subagentRuns = (children:SessionSummary[])=>session
    ? joinSessionSubagents(session.sessionId,[...events,...(state.summaryReports?.values() ?? [])],
      children as SummaryChild["session"][],new Map())
    : [];
  const delegations = (children:SessionSummary[])=>{
    if (!session) return [];
    // Only use roster children from this machine. Progress records stay out of
    // the main message stream and don't change a tool's transcript index.
    const roster = children.map(child=>({
      session:child as SummaryChild["session"],
      title:child.title || child.name || child.sessionId.slice(0,8),
    }));
    const runs = subagentRuns(children);
    // A process can die before emitting a final progress snapshot. Settle
    // only its open calls; a later process may have started new ones.
    const exit = events.findLastIndex(ev=>ev.event.kind==="status" &&
      (ev.event.data as {phase?:string}|undefined)?.phase==="exited");
    if (exit>=0 && runs.some(run=>run.status==="running")) {
      const ended = new Set<unknown>();
      for (let i=0;i<exit;i++) {
        const event = events[i].event;
        if (event.kind!=="tool_call") continue;
        const data = event.data as Record<string,unknown>|undefined;
        ended.add(data?.toolCallId ?? data?.id);
      }
      for (const run of runs) if (run.status==="running" && ended.has(run.toolCallId)) {
        run.status="cancelled";
        run.endedAt=events[exit].ts;
        delete run.activity;
      }
    }
    return summarySubagents(runs,roster);
  };
  const outputs = () => cache.outputs ??= sessionOutputs(events);
  const edits = () => cache.value ??= sessionEdits(events);
  const projection = projectRows(state, roundEnds, events,level);
  const dead = session?.state === "dead";
  const mirrorRunning = dead && session.tracked !== true && session.vendor === "gemini" && session.status === "running";
  const live = !!session && (!dead || mirrorRunning);
  // A running, unprobed mirror can have an open turn without a process
  // managed by us. Keep its plan and work visible but omit the activity controls.
  const turn = live ? sessionActivity(events) : {kind:"idle" as const};
  const activity = dead ? {kind:"idle" as const} : turn;
  const unsettled = live && !lifecycleKnown(events);
  // A missing roster is not evidence that an agent has stopped.
  const settled = session ? !unsettled && turn.kind==="idle"
    : lifecycleKnown(events) && sessionActivity(events).kind==="idle";
  const roundOpen = live && (turn.kind !== "idle" || unsettled);
  const plan = live && (turn.kind !== "idle" || (session.state !== "alive" && unsettled))
    ? runningPlan(events) : undefined;
  let pendingTools: TranscriptEntry[] = [];

  // Track which tool call IDs are actually rendered in this transcript so an orphan
  // `tool_result` without a matching `tool_call` is never silently dropped.
  const renderedCallIds = new Set<string>();
  for (const entry of projection.entries) {
    if (entry.kind === "tool_call") {
      renderedCallIds.add(entry.toolCallId || entry.id);
    }
  }

  function flushTools() {
    if (pendingTools.length === 0) return;
    items.push({
      kind: "tool_run", turn: "settled", latest: false,
      id: `run-${pendingTools[0].id}`,
      calls: pendingTools,
      results: projection.toolResults,
    });
    pendingTools = [];
  }

  for (const entry of projection.entries) {
    if (entry.kind === "tool_call") {
      // Speech before the last tool call is progress, not a final reply.
      if(rounds.length) delete rounds[rounds.length-1].answer;
      pendingTools.push(entry);
      continue;
    }
    // Paired tool_results are displayed inside their tool_call card; only hide when the
    // matching call is actually present in `renderedCallIds`.
    if (
      entry.kind === "tool_result" &&
      entry.toolCallId &&
      renderedCallIds.has(entry.toolCallId) &&
      !state.history && state.toolResults[entry.toolCallId]
    ) {
      continue;
    }

    flushTools();

    if (entry.kind === "user") {
      if (projection.dividers.has(entry.seq)) {
        items.push({ kind: "time_divider", id: `td-${entry.id}`, at: entry.ts });
      }
      const roundIdx = rounds.length;
      rounds.push({
        id: entry.id,
        index: roundIdx,
        label: entry.text.trim().slice(0, 60) || `Round ${roundIdx + 1}`,
        prompt: summaryText(entry.text,SUMMARY_PROMPT_LIMIT),
        ts: entry.ts,
        endedAt:roundEnds[roundIdx],
        // Errors belong to the affected step. Only a failed turn tints the history dot.
        hasError: projection.spans.get(entry.seq)?.outcome==="failed",
      });
      roundDisplayIndices.push(items.length);
      items.push({ kind: "entry", id: entry.id, entry, roundIndex: roundIdx, sent:projection.sentInputs.get(entry.seq) });
      continue;
    }

    if (entry.kind === "assistant" && rounds.length > 0 && entry.text.trim()) {
      rounds[rounds.length - 1].answer = summaryText(entry.text,SUMMARY_ANSWER_LIMIT);
    }

    items.push({ kind: "entry", id: entry.id, entry });
  }

  flushTools();
  // Results arrive independently. Only the newest turn can still have pending
  // calls, and only its last group can auto-open before the answer arrives.
  if (!settled) {
    let latest = true;
    for (let i = items.length - 1; i > (roundDisplayIndices.at(-1) ?? -1); i--) {
      const row = items[i];
      if (row.kind === "tool_run") {
        row.turn = roundOpen ? "running" : "unsettled";
        row.latest = latest;
        latest = false;
      } else if (row.kind === "entry" && row.entry.kind === "assistant" && row.entry.text.trim()) {
        latest = false;
      }
    }
  }
  if (!expanded) return { items, rounds, roundDisplayIndices, activity, plan, roundOpen, edits, usage, board, outputs, delegations, subagentRuns, recorded };

  // Fold after pairing results, so a hidden tool's output never becomes an
  // orphan. Navigation indexes must refer to the visible list, not raw events.
  const visible = items.slice(0, roundDisplayIndices[0]);
  // A bounded replay can begin in the middle of a response. Use the first
  // agent row as its anchor, without fabricating a user turn or a duration.
  const first = visible.find(row => row.kind === "tool_run" ||
    (row.kind === "entry" && (row.entry.kind === "assistant" || row.entry.kind === "thought")));
  const anchor = first?.kind === "tool_run" ? first.calls[0] : first?.kind === "entry" ? first.entry : undefined;
  if (first && anchor) {
    visible.splice(visible.indexOf(first), 0, {
      kind: "response", id: `response-${anchor.id}`, anchor,
      latest: rounds.length === 0, collapsible: false, expanded: true,
    });
  }
  const indices: number[] = [];
  function appendSummary(body: TranscriptDisplayItem[], anchor: TranscriptEntry,active:boolean) {
    const parts=[];
    let edit:TurnEdits|undefined;
    for (const row of body) {
      if (row.kind !== "tool_run") continue;
      for (const call of row.calls) {
        if (!active && call.toolCallId) edit ??= edits().turnByToolCall.get(call.toolCallId);
        const result=row.results[call.toolCallId || call.id];
        if (!result || result.batch || result.isError || (result.exitCode ?? 0)!==0) continue;
        parts.push(imagePart(call,result));
      }
    }
    if (edit) visible.push({kind:"turn_edits",id:"turn-edits-"+anchor.id,turn:edit,anchor});
    const images=imagesOfParts(parts);
    if (images.length) visible.push(gallery(anchor,images));
  }
  if (anchor) {
    appendSummary(visible, anchor,!rounds.length && roundOpen);
    const last=visible.findLast(row=>row.kind==="tool_run" ||
      (row.kind==="entry" && row.entry.kind==="assistant" && row.entry.text.trim()));
    indices.push(visible.findIndex(row=>row.kind==="response"));
    for(const round of rounds){
      round.index++;
      if(!round.prompt) round.label=`Round ${round.index+1}`;
    }
    rounds.unshift({id:anchor.id,index:0,label:"",prompt:"",ts:"",
      answer:last?.kind==="entry"?summaryText(last.entry.text,SUMMARY_ANSWER_LIMIT):undefined,
      hasError:false});
  }
  const vendor=session?.vendor;
  const identities=responseIdentities(events,vendor==="codex" || vendor==="claude" || vendor==="gemini"?{vendor}:{});
  for (const [i, start] of roundDisplayIndices.entries()) {
    const prompt = items[start];
    if (prompt.kind !== "entry") continue;
    indices.push(visible.length);
    visible.push(anchor?{...prompt,roundIndex:i+1}:prompt);
    const end = roundDisplayIndices[i + 1] ?? items.length;
    const divider = items[end - 1]?.kind === "time_divider";
    const body = items.slice(start + 1, end - Number(divider));
    const tail = body.at(-1);
    if (tail) {
      const active = i === roundDisplayIndices.length - 1 && roundOpen;
      const open = expanded.has(prompt.entry,active);
      // Errors and unmatched results stay visible even if they arrive after
      // the answer. A closing thought shouldn't displace the answer either.
      const lastTool = body.findLastIndex(row=>row.kind==="tool_run");
      // The answer is the entire run of paragraphs since the last tool,
      // even when a notice or thought separates two text blocks.
      const answer = new Set(body.slice(lastTool+1).filter(row=>
        row.kind==="entry" && row.entry.kind==="assistant" && row.entry.text.trim()));
      const closing = answer.size ? undefined : body[lastTool] ?? tail;
      const keep = (row: TranscriptDisplayItem) => {
        if(row===closing || answer.has(row))return true;
        if(row.kind!=="entry")return false;
        if(row.entry.kind==="assistant" && !row.entry.text.trim())return true;
        if(row.entry.kind==="error" || row.entry.kind==="tool_result")return true;
        if(!row.entry.log)return false;
        const [slot]=planAgentRun([{type:DATA_PART.log,data:row.entry.log}],false);
        return slot?.kind==="part" && slot.visibility==="always";
      };
      const span=projection.spans.get(prompt.entry.seq);
      const identity=span?.promptIndex===undefined?undefined:identities.get(span.promptIndex);
      visible.push({
        kind: "response", span, identity,
        outcome: span?.outcome ?? ((i < roundDisplayIndices.length-1 || settled) && !answer.size ? "cancelled" : undefined),
        id: `response-${prompt.id}`, anchor: prompt.entry, end: roundEnds[i],
        latest: i === roundDisplayIndices.length - 1, collapsible: body.some(row => !keep(row)), expanded: open,
      });
      for (const row of body) {
        if (open || keep(row)) visible.push(row);
      }
      appendSummary(body, prompt.entry,active);
    }
    if (divider) visible.push(items[end - 1]);
  }
  if (live && state.agents?.running.length) visible.push({kind:"waiting",id:"waiting",agents:state.agents});
  if (state.taskCache && state.taskCache.minutes!==stallMinutes) {
    state.taskCache.rows = backgroundTasks(events,0,stallMinutes*60_000);
    state.taskCache.minutes = stallMinutes;
  }
  const tasks = state.taskCache?.rows;
  if (tasks?.length) visible.push({kind:"tasks",id:"background-tasks",tasks});
  const tool = screenInUse(events);
  if (tool !== undefined) visible.push({kind:"screen",id:"screen-control",tool});
  if (plan || activity.kind !== "idle") visible.push({kind:"activity",id:"activity"});
  return { items: visible, rounds, roundDisplayIndices: indices, activity, plan, roundOpen, edits, usage, board, outputs, delegations, subagentRuns, recorded };
}
