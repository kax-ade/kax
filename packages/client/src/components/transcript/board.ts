/**
 * The plan and the sub-agents, read off the same transcript array {@link sessionActivity} reads.
 *
 * Two derivations rather than one, because they answer different questions and are scoped
 * differently — deliberately, and the asymmetry is the only non-obvious thing here:
 *
 * - **The plan is the newest one in the session.** A `plan` is a replacement, never a delta
 *   (protocol `PlanData`), and Claude's `TodoWrite` list outlives the turn that created it — a
 *   checklist set two turns ago and still being worked through is *the* plan, so scoping it to the
 *   current turn would blank the board halfway through the work it describes.
 * - **Sub-agents and shells are scoped to the current turn**, because a delegation that ran three
 *   turns ago is history and history is what the scrollback is for. The boundary is the last
 *   `user_message`, so a finished turn's rows stay on the board while the session is idle: what
 *   just happened is the most useful thing the board can show once nothing is happening. A row
 *   still **running** at the boundary carries over — a child or a command that has not reported
 *   back is current work whoever is typing — and closes in the turn where its notification lands.
 *
 * **Not the `subagent_start` / `subagent_end` markers**, though they exist
 * (`crates/cadre-adapter/src/claude_tail/thread.rs`). `lane_change()` emits them on every *lane
 * switch* in the reconstructed thread, so a sub-agent that is still working "ends" the moment the
 * transcript interleaves one main-thread record. They are lane markers, not lifetimes. The spawn
 * call and its `tool_result` are a true start/end pair, they mean the same thing on the SDK and
 * mirror paths, and reading them needs no Rust change at all — except that current Claude launches
 * `Agent` *asynchronously*, and then the result is only the launch (`async: true` on the event);
 * the real end is the `<task-notification>` naming the call, which the adapter parses into a
 * `task` on the `status` event. **Shells** follow the same shape: a `Bash` result naming a
 * `backgroundTaskId` opens the row, the notification closes it.
 *
 * **The board is also the join point to the child's own session.** Discovery adopts each child's
 * transcript as a session linked to its parent (`docs/superpowers/specs/2026-09-03-native-subagents-
 * design.md`), and a row learns which one it is - from the result (Claude's `agentId`, Codex's
 * `agent_id`) or, failing that, from a child that names this call (`parentToolCallId`, the SDK-mode
 * case where the live stream's result carries no id). A row with a `sessionId` is a thing you can
 * open; {@link joinSubagents} runs the same match the other way, so the roster's children learn
 * whether they are still running.
 */

import type { SessionEventMsg } from "@cadre/protocol";
import { isSubagentEvent } from "../../store/subagents.js";

/** One task in the agent's plan, coerced. Mirrors `convert.ts`'s `CadrePlanEntry` for its reasons. */
export type BoardPlanEntry = { content: string; status: string; priority: string };

export type SubagentStatus = "running" | "done" | "failed";

export interface SubagentRow {
  toolCallId: string;
  /** What the agent said it delegated. Untrusted model output — render as text. */
  label: string;
  status: SubagentStatus;
  /** When the spawn call was made, for the elapsed reading. */
  startedAt: string;
  /** When its result arrived; absent while it is still running. */
  endedAt?: string;
  /**
   * The child's own id as the vendor reports it - Claude's `agentId`, Codex's `agent_id` - once the
   * result has named it. The child's *session* id follows the vendor's file naming: `agent-<id>` for
   * Claude (the transcript's stem), the id itself for Codex (the rollout's thread id).
   */
  agentId?: string;
  /** The child's session, once it can be named. See {@link attachSubagentSessions}. */
  sessionId?: string;
}

/**
 * A `Bash` call Claude runs in the background — or one moved there after its timeout. Opened by the
 * result that names the task, closed by the `<task-notification>` that names the call
 * (`docs/superpowers/specs/2026-09-07-claude-shells-design.md` §2.4). The output lives in a file the
 * daemon reads by `(sessionId, taskId)`, which is what makes a row a thing you can open.
 */
export interface ShellRow {
  toolCallId: string;
  /** Claude's background task id: the `backgroundTaskId` on the result, the output file's stem. */
  taskId: string;
  /** `input.description`, else the command's first line. Untrusted model output — render as text. */
  label: string;
  /** `input.command`, whole, for the pane's header. */
  command: string;
  status: SubagentStatus;
  /** When the `Bash` call was made. */
  startedAt: string;
  /** When the notification arrived; absent while the command runs. */
  endedAt?: string;
  /** From the notification's summary — `completed (exit code 0)`, `failed with exit code 1`. */
  exitCode?: number;
}

export interface AgentBoard {
  /** `undefined` for "this session has no plan", which is not the same as a plan with no entries. */
  plan?: BoardPlanEntry[];
  subagents: SubagentRow[];
  shells: ShellRow[];
}

/**
 * How far along a plan is, as completed-over-total.
 *
 * One function because the count appears twice — on the Summary card's Plan section and on the
 * scrollback's `PlanPart` line — and "how much is left?" must not have two answers.
 */
export function planProgress(entries: readonly { status: string }[]): { done: number; total: number } {
  return { done: entries.filter((entry) => entry.status === "completed").length, total: entries.length };
}

/**
 * The names the vendors give their delegation tools. Not CADRE concepts; they are what the wire
 * carries. Claude Code renamed `Task` to `Agent` in 2.1.x and both are matched, since a transcript
 * from before the rename still says the old one. `spawn_agent` is Codex's.
 */
export const SPAWN_TOOLS: ReadonlySet<string> = new Set(["Task", "Agent", "spawn_agent", "invoke_subagent"]);
/** Codex ends a child explicitly; its `close_agent` names the child, not the spawn call. */
export const CLOSE_TOOL = "close_agent";
/** Claude's shell tool. A call becomes a row only when its result names a background task. */
const BASH_TOOL = "Bash";
/**
 * Claude's tools for stopping a background task: `TaskStop` (`task_id`), and `KillShell`
 * (`shell_id`) before it. A shell stopped this way gets **no** `<task-notification>`, so the
 * stop's own successful result is the shell's end; without it the row stayed "running" for good.
 */
const STOP_TOOLS: Readonly<Record<string, string>> = { TaskStop: "task_id", KillShell: "shell_id" };
/** The `status` phase `human_turn` gives a turn that was nothing but a `<task-notification>`. */
const NOTIFICATION_PHASE = "task_notification";

const LABEL_LIMIT = 60;

function dataOf(event: SessionEventMsg): Record<string, unknown> {
  const data = event.event.data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

function idOf(data: Record<string, unknown>): string | undefined {
  const raw = data.toolCallId ?? data.id;
  return typeof raw === "string" && raw !== "" ? raw : undefined;
}

function text(value: unknown, limit = LABEL_LIMIT): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const clean = String(value).replace(/\s+/gu, " ").trim();
  if (clean === "") return undefined;
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

/**
 * The child a spawn's result named, in either vendor's spelling.
 *
 * Claude's transcript normaliser puts `agentId` on the event (the record-level `toolUseResult`);
 * Codex's `spawn_agent` answers with a JSON string, `{"agent_id": "…", "nickname": "…"}`, which rides
 * in `output` like every other tool result and is parsed here rather than in Rust, because it is the
 * one tool whose output the board reads. Untrusted either way: only a non-empty string is accepted.
 */
export function childIdOf(data: Record<string, unknown>): string | undefined {
  if (typeof data.agentId === "string" && data.agentId !== "") return data.agentId;
  const parsed = codexSpawnOutput(data);
  const id = parsed?.agent_id;
  if (typeof id === "string" && id !== "") return id;
  return agySpawnConversationId(data);
}

/** Antigravity's answer to `invoke_subagent`, which embeds a JSON block carrying `conversationId`. */
function agySpawnConversationId(data: Record<string, unknown>): string | undefined {
  const output = typeof data.output === "string" ? data.output : "";
  const marker = output.indexOf("Created the following subagent:");
  if (marker === -1) return undefined;
  const brace = output.indexOf("{", marker);
  if (brace === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escape = false;
  let end = -1;
  for (let i = brace; i < output.length; i += 1) {
    const ch = output[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end === -1) return undefined;
  try {
    const parsed = JSON.parse(output.slice(brace, end)) as unknown;
    const id = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).conversationId : undefined;
    return typeof id === "string" && id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Codex's answer to `spawn_agent`, parsed, or `undefined` for any other result. */
export function codexSpawnOutput(data: Record<string, unknown>): { agent_id?: unknown; task_name?: unknown; nickname?: unknown } | undefined {
  const output = typeof data.output === "string" ? data.output.trim() : "";
  // Trimmed first: a trailing newline on the tool's output is the ordinary case, and one that read
  // as "not JSON" closed the row on the spawn's answer - so the child fell off the strip while it ran.
  // (Raised by an independent review.)
  if (!output.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(output) as unknown;
    return typeof parsed === "object" && parsed !== null && ("agent_id" in parsed || "task_name" in parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The notification's parsed tags, when this `status` event is one. The adapter parses them once
 * (`task_notification.rs`); here they are only read. The join to a row is `toolUseId` when the
 * notification carries one, else `taskId` — the corpus holds Agent notifications with only a
 * `<task-id>`, and an agent's task id is its agent id, which the launch result named.
 */
export function taskNotificationOf(
  data: Record<string, unknown>,
): { toolUseId?: string; taskId?: string; status?: string; summary?: string } | undefined {
  if (data.phase !== NOTIFICATION_PHASE) return undefined;
  const task = typeof data.task === "object" && data.task !== null ? (data.task as Record<string, unknown>) : undefined;
  if (!task) return undefined;
  const toolUseId = typeof task.toolUseId === "string" && task.toolUseId !== "" ? task.toolUseId : undefined;
  const taskId = typeof task.taskId === "string" && task.taskId !== "" ? task.taskId : undefined;
  if (toolUseId === undefined && taskId === undefined) return undefined;
  return {
    ...(toolUseId === undefined ? {} : { toolUseId }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(typeof task.status === "string" ? { status: task.status } : {}),
    ...(typeof task.summary === "string" ? { summary: task.summary } : {}),
  };
}

/** `completed (exit code 0)` / `failed with exit code 1` → the number; a stop has none. */
function exitCodeOf(summary: string | undefined): number | undefined {
  const match = summary === undefined ? null : /exit code (\d+)/u.exec(summary);
  return match ? Number(match[1]) : undefined;
}

/**
 * Close a row on its notification. `completed` is done; anything else Claude writes — `failed`,
 * `killed` — is a failure, because the command did not finish what it was asked to do.
 */
function closeOnNotification(row: { status: SubagentStatus; endedAt?: string }, status: string | undefined, ts: string): void {
  row.status = status === "completed" ? "done" : "failed";
  row.endedAt = ts;
}

/** Antigravity's checklist tool — fallback when an ACP stream does not also emit a `plan` event. */
const AGY_STEPS_TOOL = "update_steps";

function agyStepStatus(raw: unknown): "pending" | "in_progress" | "completed" {
  if (raw === "in_progress") return "in_progress";
  if (raw === "done" || raw === "completed") return "completed";
  return "pending";
}

/**
 * Parse Antigravity's `update_steps` input (`{ steps: [{ title, status }] }`) into raw plan
 * entries, matching `crates/cadre-adapter/src/plan.rs` (`plan_entries` + `agy_step_status`).
 *
 * Returns `undefined` when `steps` is missing or any item lacks a string `title` — rejecting the
 * whole list rather than shortening it, so a malformed call leaves the last good plan standing.
 * An empty array returns `[]` because a cleared checklist is a valid replacement.
 */
function extractUpdateStepsEntries(input: Record<string, unknown>): Record<string, unknown>[] | undefined {
  let rawSteps = input.steps;
  if (typeof rawSteps === "string") {
    try {
      rawSteps = JSON.parse(rawSteps) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(rawSteps)) return undefined;
  const out: Record<string, unknown>[] = [];
  for (const item of rawSteps) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
    const title = (item as Record<string, unknown>).title;
    if (typeof title !== "string") return undefined;
    out.push({
      content: title,
      status: agyStepStatus((item as Record<string, unknown>).status),
      priority: "medium",
    });
  }
  return out;
}

function planEntriesFromEvent(event: SessionEventMsg): unknown[] | undefined {
  const kind = event.event.kind;
  if (kind === "plan") {
    const raw = dataOf(event).entries;
    return Array.isArray(raw) ? raw : undefined;
  }
  if (kind === "tool_call") {
    const data = dataOf(event);
    if (data.name !== AGY_STEPS_TOOL) return undefined;
    const input = typeof data.input === "object" && data.input !== null ? (data.input as Record<string, unknown>) : {};
    return extractUpdateStepsEntries(input);
  }
  return undefined;
}

function normalizePlanEntries(entries: readonly unknown[]): BoardPlanEntry[] {
  return entries.map((raw) => {
    const entry = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    return {
      content: text(entry.content, 200) ?? "",
      status: typeof entry.status === "string" && entry.status !== "" ? entry.status : "pending",
      priority: typeof entry.priority === "string" && entry.priority !== "" ? entry.priority : "medium",
    };
  });
}

/**
 * The current plan to show inline while a turn is running, or `undefined` when nothing should be
 * drawn in the live activity area.
 *
 * Uses the same session-wide plan extraction as {@link agentBoard} (including Antigravity's
 * `update_steps` fallback), with one extra rule for live relevance: a checklist that was already
 * 100% completed in an *earlier* turn (before the newest `user_message`) is hidden during a new
 * turn so stale finished work does not clutter an unrelated prompt. A checklist that still has
 * unfinished items carries across turns, and one updated in the current turn stays visible until
 * the turn settles so the reader sees the final step check off.
 */
export function runningPlan(events: readonly SessionEventMsg[]): BoardPlanEntry[] | undefined {
  let entries: unknown[] | undefined;
  let updatedInCurrentTurn = false;

  for (const event of events) {
    if (isSubagentEvent(event)) continue;
    if (event.event.kind === "user_message") {
      updatedInCurrentTurn = false;
      continue;
    }
    const next = planEntriesFromEvent(event);
    if (next !== undefined) {
      entries = next;
      updatedInCurrentTurn = true;
    }
  }

  if (entries === undefined || entries.length === 0) return undefined;
  const plan = normalizePlanEntries(entries);
  const { done, total } = planProgress(plan);
  if (!updatedInCurrentTurn && done === total) return undefined;
  return plan;
}

/**
 * The board's contents, or `{subagents: [], shells: []}` with no plan when there is nothing to draw.
 *
 * One forward pass. Forward rather than backward because a sub-agent's row is built from a pair of
 * events and the call always precedes its result, so a forward scan needs no second lookup — and
 * the pass is over the whole array either way, since the newest plan may be anywhere in it.
 *
 * A `plan` whose `entries` is **not an array is ignored**, and the last good plan is left standing.
 * Coercing it to `[]` — the tempting one-liner — would render as "the plan is now empty", so a
 * malformed event upstream would tell a reader the agent had abandoned its plan. `entries: []` is a
 * different thing and does mean exactly that, because it *is* an array.
 */
export function agentBoard(events: readonly SessionEventMsg[]): AgentBoard {
  // The raw entries of the newest well-formed plan, normalized *once* after the pass. Normalizing
  // inside the loop would sanitize every superseded checklist too, and a session that revises a
  // long plan a hundred times is the ordinary case for the tool that emits them.
  let entries: unknown[] | undefined;
  let subagents: SubagentRow[] = [];
  let shells: ShellRow[] = [];
  const byId = new Map<string, SubagentRow>();
  const shellById = new Map<string, ShellRow>();
  // Every `Bash` call of the turn, by id. Most finish in the foreground and are forgotten with the
  // turn; the one whose result names a background task becomes a row, and needs the call's
  // description, command and time — none of which the result repeats.
  const bashCalls = new Map<string, { command: string; label: string; ts: string }>();
  // Every stop call still awaiting its result, by id: the task it names. Its result says whether it
  // worked. Kept across a turn boundary, unlike `bashCalls`: a stop's result is the only end its
  // shell will ever get, so losing the pair to a message typed in between would strand the row.
  const stopCalls = new Map<string, string>();

  for (const event of events) {
    // A subagent's own calls are not this session's board (#1033): its shells are not ours.
    if (isSubagentEvent(event)) continue;
    const kind = event.event.kind;

    if (kind === "user_message") {
      // A new turn. The plan carries over, and so does anything still *running* — a child or a
      // shell that has not reported back is current work, whoever is typing. What the boundary
      // forgets is finished work, which the scrollback already holds.
      subagents = subagents.filter((row) => row.status === "running");
      shells = shells.filter((row) => row.status === "running");
      byId.clear();
      for (const row of subagents) byId.set(row.toolCallId, row);
      shellById.clear();
      for (const row of shells) shellById.set(row.toolCallId, row);
      bashCalls.clear();
      continue;
    }

    if (kind === "plan") {
      const raw = dataOf(event).entries;
      if (Array.isArray(raw)) entries = raw;
      continue;
    }

    if (kind === "status") {
      // The notification is the true end of an async child and of every background shell
      // (§2.4): it names the call, and the call is the row's key in both maps.
      const notice = taskNotificationOf(dataOf(event));
      if (!notice) continue;
      // By the call when the notification names one - and then *only* by the call, since a
      // notification for a call this board never saw must not close some other row that happens
      // to share an id. By the task id only when there is no call to go by. One notification ends
      // one row: a child matched is a child, and the shells are not consulted. (Second-pass review.)
      const byCall = notice.toolUseId !== undefined;
      const child = byCall
        ? byId.get(notice.toolUseId!)
        : subagents.find((row) => row.agentId !== undefined && row.agentId === notice.taskId);
      if (child) {
        if (child.status === "running") closeOnNotification(child, notice.status, event.ts);
        continue;
      }
      const shell = byCall ? shellById.get(notice.toolUseId!) : shells.find((row) => row.taskId === notice.taskId);
      if (shell && shell.status === "running") {
        closeOnNotification(shell, notice.status, event.ts);
        const exitCode = exitCodeOf(notice.summary);
        if (exitCode !== undefined) shell.exitCode = exitCode;
      }
      continue;
    }

    if (kind === "tool_call") {
      const data = dataOf(event);
      const input = typeof data.input === "object" && data.input !== null ? (data.input as Record<string, unknown>) : {};
      if (data.name === AGY_STEPS_TOOL) {
        const next = extractUpdateStepsEntries(input);
        if (next !== undefined) entries = next;
        continue;
      }
      if (data.name === BASH_TOOL) {
        const toolCallId = idOf(data);
        const command = typeof input.command === "string" ? input.command : "";
        if (toolCallId !== undefined) {
          bashCalls.set(toolCallId, {
            command,
            label: text(input.description) ?? text(command.split("\n")[0]) ?? "shell",
            ts: event.ts,
          });
        }
        continue;
      }
      const stopKey = typeof data.name === "string" && Object.hasOwn(STOP_TOOLS, data.name) ? STOP_TOOLS[data.name] : undefined;
      if (stopKey !== undefined) {
        const toolCallId = idOf(data);
        const target = text(input[stopKey], 200);
        if (toolCallId !== undefined && target !== undefined) stopCalls.set(toolCallId, target);
        continue;
      }
      if (data.name === CLOSE_TOOL) {
        // Codex's spawn call returns as soon as the child exists, so its result is not the end of
        // the child; `close_agent` is. Matched by the child's id, which the spawn's result named.
        const target = text(input.target, 200);
        const row = target === undefined ? undefined : subagents.find((candidate) => candidate.agentId === target);
        if (row && row.status === "running") {
          row.status = "done";
          row.endedAt = event.ts;
        }
        continue;
      }
      if (typeof data.name !== "string" || !SPAWN_TOOLS.has(data.name)) continue;
      const toolCallId = idOf(data);
      // Unpairable: no id means no result can ever be matched to it, so it would spin forever.
      if (toolCallId === undefined || byId.has(toolCallId)) continue;
      const row: SubagentRow = {
        toolCallId,
        // Claude: the parent's one-line description. Codex: the brief's first line. Antigravity: `Role`/`TypeName`/`Prompt`.
        label: text(input.description) ?? text(input.Role) ?? text(input.subagent_type) ?? text(input.TypeName) ?? text(input.message) ?? text(input.Prompt) ?? text(data.title) ?? "subagent",
        status: "running",
        startedAt: event.ts,
      };
      byId.set(toolCallId, row);
      subagents.push(row);
      continue;
    }

    if (kind === "tool_result") {
      const data = dataOf(event);
      const toolCallId = idOf(data);
      if (toolCallId === undefined) continue;
      const stopped = stopCalls.get(toolCallId);
      if (stopped !== undefined) {
        stopCalls.delete(toolCallId);
        // A stop that failed (no such task, already ended) ends nothing.
        const shell = data.isError === true ? undefined : shells.find((row) => row.taskId === stopped);
        if (shell && shell.status === "running") closeOnNotification(shell, "killed", event.ts);
        continue;
      }
      const bash = bashCalls.get(toolCallId);
      if (bash) {
        // A `Bash` result that names a task is a command that went on without the agent — asked
        // for (`run_in_background`) or not (moved there after its timeout). One that names none
        // finished in the foreground and is the scrollback's.
        const taskId = typeof data.backgroundTaskId === "string" && data.backgroundTaskId !== "" ? data.backgroundTaskId : undefined;
        if (taskId !== undefined && !shellById.has(toolCallId)) {
          const row: ShellRow = { toolCallId, taskId, label: bash.label, command: bash.command, status: "running", startedAt: bash.ts };
          shellById.set(toolCallId, row);
          shells.push(row);
        }
        continue;
      }
      const row = byId.get(toolCallId);
      // Every tool result passes through here, and all but the delegations miss — which is the
      // cheap way to avoid a second index of which ids were spawn calls.
      if (!row) continue;
      const agentId = childIdOf(data);
      if (agentId !== undefined) row.agentId = agentId;
      if (data.isError === true) {
        row.status = "failed";
        row.endedAt = event.ts;
      } else if (codexSpawnOutput(data) !== undefined || data.async === true) {
        // Codex answers a spawn with the child's id while the child runs on; the row stays open
        // until `close_agent` names it. Claude's *async* launch is the same shape, and its end is
        // the notification naming this call. A synchronous Claude result *is* the completion.
      } else {
        row.status = "done";
        row.endedAt = event.ts;
      }
    }
  }

  if (entries === undefined) return { subagents, shells };
  return { plan: normalizePlanEntries(entries), subagents, shells };
}

/** A child as the join needs it: its session, and the parent's call when the vendor recorded one. */
export interface ChildRef {
  sessionId: string;
  parentToolCallId?: string | undefined;
  subagentPath?: string | undefined;
}

/** The session ids a child could be filed under, given what the vendor named it. */
function childSessionIds(agentId: string): readonly string[] {
  return [`agent-${agentId}`, agentId];
}

/**
 * Give each row its child session, both ways round.
 *
 * A row that named its child (`agentId`) finds the session by the vendor's file naming; a row that
 * did not - the live SDK stream's `tool_result` carries no `agentId` - is found *by* a child that
 * names the call (`parentToolCallId`, from Claude's sidecar). Rows for children the roster does not
 * hold stay as they are, which is the mirror case before discovery has adopted the file.
 */
export function attachSubagentSessions<R extends { toolCallId: string; agentId?: string; sessionId?: string; taskName?: string }>(
  rows: readonly R[],
  children: readonly ChildRef[],
): R[] {
  const known = new Set(children.map((child) => child.sessionId));
  const byCall = new Map<string, string>();
  const byTask = new Map<string, string | undefined>();
  for (const child of children) {
    if (child.parentToolCallId !== undefined) byCall.set(child.parentToolCallId, child.sessionId);
    const task = child.subagentPath?.split(/[\\/]/u).at(-1);
    if (task) byTask.set(task, byTask.has(task) ? undefined : child.sessionId);
  }
  return rows.map((row) => {
    const named = row.agentId === undefined ? undefined : childSessionIds(row.agentId).find((id) => known.has(id));
    const sessionId = named ?? byCall.get(row.toolCallId) ??
      (row.agentId === undefined && row.taskName !== undefined ? byTask.get(row.taskName) : undefined);
    return sessionId === undefined ? row : { ...row, sessionId };
  });
}

/**
 * Whether the strip below the board has taken this delegation over.
 *
 * The board and the strip used to draw the same row twice - "1 agent running" above "1 subagent
 * running", the same child under each - because the board listed *every* delegation and the strip
 * listed the running ones again, one line lower. The two surfaces answer different questions (the
 * board is the history of what was delegated, the strip is what is running *now*), and the fix is
 * to make them disjoint rather than to delete either: this predicate is the boundary, negated by
 * `AgentBoard` and applied by `SubagentStrip` through {@link joinSubagents}, so the two cannot
 * drift apart into overlapping again.
 *
 * A row is the strip's only when the strip can actually draw it - it needs the *child session* for
 * the vendor and the title - so a running delegation the roster has not adopted yet stays on the
 * board. That is what keeps a row from vanishing from both surfaces in the window before discovery
 * catches up.
 */
export function stripOwnsSubagentRow(row: SubagentRow): boolean {
  return row.status === "running" && row.sessionId !== undefined;
}

/**
 * Whether each child is still running, by the parent's own account.
 *
 * No probe knows a subagent, so its summary's `state` says nothing (a mirror reads `dead` when
 * nothing of ours executes it). What *is* known is whether the parent's spawn call has returned -
 * the same pair the board draws - so this is the one answer to "running", and the strip and the
 * previewer both read it. A child no row accounts for is not running: its spawn is older than the
 * current turn, or it was adopted from a transcript whose parent this window never saw.
 */
export function joinSubagents<T extends ChildRef>(board: AgentBoard, children: readonly T[]): { child: T; running: boolean }[] {
  const rows = attachSubagentSessions(board.subagents, children);
  return children.map((child) => ({
    child,
    running: rows.some((row) => row.sessionId === child.sessionId && stripOwnsSubagentRow(row)),
  }));
}
