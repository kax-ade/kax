/**
 * "Is the image done yet?" (#1387): the work a chat started that goes on without the agent, and
 * where each piece of it stands - queued, running, stuck, failed or done.
 *
 * # What counts as a background task
 *
 * Two kinds, both read off the transcript the client already holds, so this needs nothing new from
 * the daemon or the plugins:
 *
 * - **Background shells.** A `Bash` call Claude ran in the background, or moved there after its
 *   timeout. {@link agentBoard} already pairs the call with the `<task-notification>` that ends it;
 *   its rows are reused here as they are.
 * - **Plugin jobs.** A plugin tool (one the daemon serves as `mcp__cadre__<plugin>__<tool>`) that
 *   answers with a job: an object with a string `id` and a `status` or `state` this file knows
 *   ({@link JOB_STATUSES}), either at the top or under `run`. Asset Studio's operations
 *   (`generate_image`, `edit_image`, `operation_status`) and the Unreal plugins' runs (`build`,
 *   `build_status`, `run_tests`, …) answer that way; any plugin whose tools use the same shape is
 *   picked up without a change here. The newest answer about an `id` is its status.
 *
 * Background **subagents** are not listed: `WaitingAgents` already draws them, from the vendor's own
 * reports, and a second row about the same agents would be two answers to one question.
 *
 * # What "stuck" means
 *
 * No progress heard, which is #1396's meaning of the word: a plugin job still queued or running
 * whose **newest answer** is older than the stalled-step threshold (Settings › Notifications), or
 * one the plugin itself calls `unresponsive`. A job reports only when the agent asks about it, so a
 * status here is as of the agent's last check; a job the agent stopped asking about is exactly the
 * one nobody can vouch for. Not measured from when the job started: an Unreal build polled every
 * minute for an hour is running, not stuck. A shell is never called stuck: a dev server left
 * running is a shell doing its job, and nothing on the wire tells the two apart.
 *
 * # Which turn
 *
 * The board's rule: what started in the current turn, and anything from an earlier turn that has not
 * settled. So a finished image stays listed until the person next writes, and a job still running
 * when they ask "is it done?" is still there to answer them. One exception: a job already **stuck**
 * when the person writes is dropped then, or one the agent abandoned would sit in every later turn.
 * They have been told it is stuck; if the agent asks about it again, its answer lists it again.
 */

import type { SessionEventMsg } from "@cadre/protocol";
import { isSubagentEvent } from "../../store/subagents.js";
import { agentBoard } from "./board.js";

/** The prefix of every tool the daemon serves to agents on behalf of plugins (`agent_tools`). */
export const PLUGIN_TOOL_PREFIX = "mcp__cadre__";

export type BackgroundTaskStatus = "queued" | "running" | "stuck" | "failed" | "done" | "cancelled";

/** A plugin job's own status, before the clock has a say. */
export type PluginJobStatus = BackgroundTaskStatus;

export interface BackgroundTask {
  /** Unique within the list: `shell:<toolCallId>` or `job:<plugin>:<job id>`. */
  key: string;
  kind: "shell" | "job";
  /** Untrusted model or plugin output - render as text. */
  label: string;
  status: BackgroundTaskStatus;
  /** When it started, for the elapsed reading. ISO 8601. */
  startedAt: string;
  /** When it settled, when it has. */
  endedAt?: string;
  /** Why it failed, in the plugin's words. Render as text. */
  error?: string;
  /** A job's newest answer, when it is an unsettled job: what "stuck" is measured from. */
  heardAt?: string;
}

/** One plugin job, as one tool answer describes it. */
export interface PluginJob {
  id: string;
  status: PluginJobStatus;
  /** What it was asked to make: its prompt, title or label. */
  label?: string;
  /** What sort of job it is (`create`, `edit`), the label of last resort. */
  jobKind?: string;
  /** When the job was made, and when it began running - the plugin's own clock. */
  createdAt?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

const LABEL_LIMIT = 60;

/** The plugins' words, Asset Studio's first and then the Unreal runs' (`unreal-shared/runs.mjs`). */
const JOB_STATUSES: Readonly<Record<string, PluginJobStatus>> = {
  queued: "queued",
  running: "running",
  completed: "done",
  failed: "failed",
  // A job the service lost on a restart: it will never finish.
  interrupted: "failed",
  cancelled: "cancelled",
  starting: "queued",
  cancelling: "running",
  // Its runner has stopped answering: the plugin's own word for stuck.
  unresponsive: "stuck",
  succeeded: "done",
  // No result and the runner is gone.
  lost: "failed",
};

/** Whether a status is one the job is still working through. */
export function unsettled(status: BackgroundTaskStatus): boolean {
  return status === "queued" || status === "running" || status === "stuck";
}

function text(value: unknown, limit = LABEL_LIMIT): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/\s+/gu, " ").trim();
  if (clean === "") return undefined;
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The object a plugin tool answered with, out of a `tool_result`'s `output`, in the shapes the two
 * vendors deliver it:
 *
 * - Claude: a string - the MCP `content` blocks JSON-encoded (`[{"type":"text","text":"{…}"}]`), or
 *   the text itself.
 * - Codex: the MCP result object, `{content, structuredContent}`.
 *
 * `structuredContent` wins when there is one, since it is the same value the text pretty-prints.
 */
export function toolAnswer(output: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 3) return undefined;
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
    try {
      return toolAnswer(JSON.parse(trimmed) as unknown, depth + 1);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(output)) {
    for (const block of output) {
      if (isRecord(block) && block.type === "text") {
        const found = toolAnswer(block.text, depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  }
  if (!isRecord(output)) return undefined;
  if (isRecord(output.structuredContent)) return output.structuredContent;
  if (Array.isArray(output.content)) return toolAnswer(output.content, depth + 1);
  return output;
}

/** The job a plugin tool's answer describes, or `undefined` for an answer that is not one. */
export function pluginJobOf(output: unknown): PluginJob | undefined {
  const whole = toolAnswer(output);
  if (!whole) return undefined;
  // An Unreal status answer is `{run, errors, progress, …}`; its start answer is the run itself.
  const answer = typeof whole.id !== "string" && isRecord(whole.run) ? whole.run : whole;
  const id = typeof answer.id === "string" && answer.id !== "" ? answer.id : undefined;
  const word = typeof answer.status === "string" ? answer.status : answer.state;
  const status = typeof word === "string" && Object.hasOwn(JOB_STATUSES, word) ? JOB_STATUSES[word] : undefined;
  if (id === undefined || status === undefined) return undefined;
  const error = isRecord(answer.error) ? text(answer.error.message, 200) : text(answer.error, 200);
  const label = text(answer.prompt) ?? text(answer.title) ?? text(answer.label);
  const jobKind = text(answer.kind);
  const stamp = (value: unknown) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined);
  const createdAt = stamp(answer.createdAt);
  const startedAt = stamp(answer.startedAt);
  const finishedAt = stamp(answer.finishedAt);
  return {
    id,
    status,
    ...(label === undefined ? {} : { label }),
    ...(jobKind === undefined ? {} : { jobKind }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(error === undefined ? {} : { error }),
  };
}

/**
 * `asset_studio` out of `mcp__cadre__asset_studio__generate_image`: the plugin a tool belongs to.
 * Job ids are the plugin's own, so two plugins may use the same one; a job is keyed by both.
 */
export function pluginOfTool(name: string): string {
  const rest = name.slice(PLUGIN_TOOL_PREFIX.length);
  const cut = rest.lastIndexOf("__");
  return cut === -1 ? rest : rest.slice(0, cut);
}

/**
 * The newest answer about a job, with what an earlier answer said and this one leaves out: a status
 * poll may carry less than the answer that started the job.
 */
export function mergeJob(newer: PluginJob, older: PluginJob | undefined): PluginJob {
  if (older === undefined) return newer;
  const label = newer.label ?? older.label;
  const jobKind = newer.jobKind ?? older.jobKind;
  const createdAt = newer.createdAt ?? older.createdAt;
  const startedAt = newer.startedAt ?? older.startedAt;
  return {
    ...newer,
    ...(label === undefined ? {} : { label }),
    ...(jobKind === undefined ? {} : { jobKind }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(startedAt === undefined ? {} : { startedAt }),
  };
}

/** `generate_image` out of `mcp__cadre__asset_studio__generate_image`, for a job with no label. */
function toolShortName(name: string): string {
  const rest = name.slice(PLUGIN_TOOL_PREFIX.length);
  const cut = rest.lastIndexOf("__");
  return (cut === -1 ? rest : rest.slice(cut + 2)).replace(/_/gu, " ");
}

/** When a job's clock starts: running since `startedAt`, else waiting since it was made. */
export function jobSince(job: PluginJob, fallback: string): string {
  return (job.status === "queued" ? job.createdAt : job.startedAt ?? job.createdAt) ?? fallback;
}

/**
 * Whether a job is stuck: the plugin says so, or it is unsettled and nothing has been heard of it
 * for the threshold since `heardAt`. `stallMs <= 0` turns the second half off.
 */
export function jobStuck(job: PluginJob, heardAt: string, now: number, stallMs: number): boolean {
  if (job.status === "stuck") return true;
  if (stallMs <= 0 || (job.status !== "queued" && job.status !== "running")) return false;
  const at = Date.parse(heardAt);
  return !Number.isNaN(at) && now - at >= stallMs;
}

interface JobRow {
  /** `<plugin>:<job id>`. */
  key: string;
  job: PluginJob;
  label: string;
  /** When this client first saw it, for a job whose answer carries no times. */
  firstSeen: string;
  /** The newest answer about it. */
  heardAt: string;
  /** When its answer said it settled, else the event that said so. */
  settledAt?: string;
}

/** Whether a row is still worth carrying into the turn a message at `ts` starts. */
function carriesOver(row: JobRow, ts: string, stallMs: number): boolean {
  if (!unsettled(row.job.status) || row.job.status === "stuck") return false;
  return !jobStuck(row.job, row.heardAt, Date.parse(ts), stallMs);
}

function pluginJobs(events: readonly SessionEventMsg[], stallMs: number): JobRow[] {
  let rows = new Map<string, JobRow>();
  // Not cleared at a message: a call made just before one can be answered just after it.
  const toolNames = new Map<string, string>();
  // Everything heard of each job, kept across messages too: a job dropped at a boundary and asked
  // about again keeps the label and start time its first answer gave.
  const known = new Map<string, { job: PluginJob; firstSeen: string }>();
  for (const event of events) {
    if (isSubagentEvent(event)) continue;
    const kind = event.event.kind;
    const data = isRecord(event.event.data) ? event.event.data : {};
    if (kind === "user_message") {
      rows = new Map([...rows].filter(([, row]) => carriesOver(row, event.ts, stallMs)));
      continue;
    }
    const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : typeof data.id === "string" ? data.id : undefined;
    if (toolCallId === undefined) continue;
    if (kind === "tool_call") {
      if (typeof data.name === "string" && data.name.startsWith(PLUGIN_TOOL_PREFIX)) toolNames.set(toolCallId, data.name);
      continue;
    }
    if (kind !== "tool_result" || data.isError === true) continue;
    const name = toolNames.get(toolCallId);
    if (name === undefined) continue;
    toolNames.delete(toolCallId);
    const answer = pluginJobOf(data.output);
    if (!answer) continue;
    const key = `${pluginOfTool(name)}:${answer.id}`;
    const held = rows.get(key);
    const before = known.get(key);
    const job = mergeJob(answer, before?.job);
    known.set(key, { job, firstSeen: before?.firstSeen ?? event.ts });
    const settled = !unsettled(job.status);
    rows.set(key, {
      key,
      job,
      label: job.label ?? job.jobKind ?? held?.label ?? toolShortName(name),
      firstSeen: before?.firstSeen ?? event.ts,
      heardAt: event.ts,
      ...(settled ? { settledAt: job.finishedAt ?? held?.settledAt ?? event.ts } : {}),
    });
  }
  return [...rows.values()];
}

/**
 * The chat's background tasks: unsettled ones first, then in the order they started. Empty when
 * there is nothing to list.
 *
 * `now` and `stallMs` decide "stuck" and are the caller's, so the row can tick and the threshold
 * can come from Settings.
 */
export function backgroundTasks(events: readonly SessionEventMsg[], now: number, stallMs: number): BackgroundTask[] {
  const tasks: BackgroundTask[] = [];
  for (const shell of agentBoard(events).shells) {
    tasks.push({
      key: `shell:${shell.toolCallId}`,
      kind: "shell",
      label: shell.label,
      status: shell.status,
      startedAt: shell.startedAt,
      ...(shell.endedAt === undefined ? {} : { endedAt: shell.endedAt }),
    });
  }
  for (const row of pluginJobs(events, stallMs)) {
    const since = jobSince(row.job, row.firstSeen);
    tasks.push({
      key: `job:${row.key}`,
      kind: "job",
      label: row.label,
      status: jobStuck(row.job, row.heardAt, now, stallMs) ? "stuck" : row.job.status,
      startedAt: since,
      ...(unsettled(row.job.status) ? { heardAt: row.heardAt } : {}),
      ...(row.settledAt === undefined ? {} : { endedAt: row.settledAt }),
      ...(row.job.error === undefined ? {} : { error: row.job.error }),
    });
  }
  return tasks
    .map((task, index) => ({ task, index }))
    .sort((a, b) => Number(unsettled(b.task.status)) - Number(unsettled(a.task.status))
      || (Date.parse(a.task.startedAt) || 0) - (Date.parse(b.task.startedAt) || 0)
      || a.index - b.index)
    .map(({ task }) => task);
}
