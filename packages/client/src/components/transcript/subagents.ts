/**
 * Every subagent a session started, over the **whole** session — the model behind the per-turn
 * "Subagents (N)" list, the header of a subagent's own tab, and the data hook the Summary card reads.
 *
 * # Why not `agentBoard`
 *
 * The board is scoped to the *current* turn by design (`board.ts`): it answers "what is delegated
 * right now". The per-turn list has to answer that question for every turn in the scrollback, and a
 * subagent's tab has to find the call that started it however long ago that was. So this is the same
 * pairing — the spawn call, its result, and for Claude's async launch the `<task-notification>`, for
 * Codex `close_agent` — without the turn boundary, and with the extra facts those surfaces draw: the
 * agent's type, the full description, the brief, and how it ended in four words rather than three.
 *
 * The parsing of the vendors' shapes is `board.ts`'s, imported rather than copied, so the board and
 * this list cannot disagree about which call is a delegation or which child a result named.
 *
 * # Built on the mirrored transcripts
 *
 * Everything here is read off events the daemon already sends for both launched and mirrored
 * sessions. Richer live data (Claude's `task_progress`, per-agent token counts) is a separate adapter
 * change; when those events exist they are a further input to this pass, and nothing that reads
 * {@link SubagentRun} has to change.
 */

import type { SessionEventMsg } from "@cadre/protocol";
import { roundOutcomeOf } from "./convert.js";
import { CLOSE_TOOL, SPAWN_TOOLS, attachSubagentSessions, childIdOf, codexSpawnOutput, taskNotificationOf, type ChildRef } from "./board.js";

/** How a subagent ended, or that it has not. */
export type SubagentRunStatus = "running" | "completed" | "failed" | "cancelled";

export interface SubagentRun {
  /** The parent's spawn call. Stable, and the key everything joins on. */
  toolCallId: string;
  /** The vendor's tool name: `Agent`, `Task` (Claude before 2.1), `spawn_agent` (Codex). */
  tool: string;
  /** `subagent_type` (Claude) or `agent_type` (Codex), when the call named one. */
  agentType?: string;
  /** Codex's name for the child, from the spawn's answer (`nickname`). */
  nickname?: string;
  /**
   * What was delegated, whole: Claude's `description`, else the brief's first line. Untrusted model
   * output - render as text, truncate for display, keep the full text for the tooltip.
   */
  description: string;
  /** The full brief (`prompt` / `message`), when the call carried one. */
  prompt?: string;
  status: SubagentRunStatus;
  startedAt: string;
  /** When it ended; absent while it runs. */
  endedAt?: string;
  /** The child's id as the vendor names it, once a result said. */
  agentId?: string;
  /** The child's session, once the roster holds it. Only then can it be opened. */
  sessionId?: string;
  /**
   * The ordinal of the human turn the spawn call was made in: 0 for the first `user_message`, -1 for
   * a call made before any (a mirror opening mid-reply).
   */
  turn: number;
}

/** The statuses Claude's notification uses for a task somebody stopped, rather than one that broke. */
const STOPPED = new Set(["killed", "stopped", "cancelled", "canceled"]);

/** Claude's text for a tool call the human interrupted with Escape. */
const INTERRUPTED = /\binterrupted by user\b/iu;

function dataOf(event: SessionEventMsg): Record<string, unknown> {
  const data = event.event.data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

function idOf(data: Record<string, unknown>): string | undefined {
  const raw = data.toolCallId ?? data.id;
  return typeof raw === "string" && raw !== "" ? raw : undefined;
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.trim();
  return clean === "" ? undefined : clean;
}

function firstLine(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return str(value.split("\n").find((line) => line.trim() !== ""));
}

function nicknameOf(data: Record<string, unknown>): string | undefined {
  const output = typeof data.output === "string" ? data.output.trim() : "";
  if (!output.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>;
    return str(parsed.nickname);
  } catch {
    return undefined;
  }
}

/**
 * Every subagent the session started, oldest first.
 *
 * One forward pass. A row opens on the spawn call and closes on:
 * - a synchronous Claude result (completed, or failed / cancelled when it is an error);
 * - Claude's `<task-notification>` naming the call, for an async launch (`async: true`);
 * - Codex's `close_agent` naming the child;
 * - the parent's turn ending `cancelled` while a *synchronous* call is still open. An async child and
 *   a Codex child outlive their turn by design, so those are left running.
 */
export function sessionSubagents(events: readonly SessionEventMsg[]): SubagentRun[] {
  const runs: SubagentRun[] = [];
  const byCall = new Map<string, SubagentRun>();
  /** Calls whose child outlives the result: Claude async launches and every Codex spawn. */
  const detached = new Set<string>();
  let turn = -1;

  const close = (run: SubagentRun, status: SubagentRunStatus, ts: string) => {
    if (run.status !== "running") return;
    run.status = status;
    run.endedAt = ts;
  };

  for (const event of events) {
    const kind = event.event.kind;
    if (kind === "user_message") {
      turn += 1;
      continue;
    }

    if (kind === "state_update") {
      const data = dataOf(event);
      if (data.state !== "idle") continue;
      if (roundOutcomeOf(str(data.stopReason)) !== "cancelled") continue;
      for (const run of runs) {
        if (run.turn === turn && !detached.has(run.toolCallId)) close(run, "cancelled", event.ts);
      }
      continue;
    }

    if (kind === "status") {
      const notice = taskNotificationOf(dataOf(event));
      if (!notice) continue;
      const run =
        notice.toolUseId !== undefined
          ? byCall.get(notice.toolUseId)
          : runs.find((candidate) => candidate.agentId !== undefined && candidate.agentId === notice.taskId);
      if (!run) continue;
      const status = notice.status === "completed" ? "completed" : STOPPED.has(notice.status ?? "") ? "cancelled" : "failed";
      close(run, status, event.ts);
      continue;
    }

    if (kind === "tool_call") {
      const data = dataOf(event);
      const input = typeof data.input === "object" && data.input !== null ? (data.input as Record<string, unknown>) : {};
      if (data.name === CLOSE_TOOL) {
        const target = str(input.target);
        const run = target === undefined ? undefined : runs.find((candidate) => candidate.agentId === target);
        if (run) close(run, "completed", event.ts);
        continue;
      }
      if (typeof data.name !== "string" || !SPAWN_TOOLS.has(data.name)) continue;
      const toolCallId = idOf(data);
      if (toolCallId === undefined || byCall.has(toolCallId)) continue;
      const prompt = str(input.prompt) ?? str(input.message);
      const agentType = str(input.subagent_type) ?? str(input.agent_type);
      const run: SubagentRun = {
        toolCallId,
        tool: data.name,
        description: str(input.description) ?? firstLine(prompt) ?? agentType ?? str(data.title) ?? "subagent",
        status: "running",
        startedAt: event.ts,
        turn,
        ...(agentType === undefined ? {} : { agentType }),
        ...(prompt === undefined ? {} : { prompt }),
      };
      byCall.set(toolCallId, run);
      runs.push(run);
      continue;
    }

    if (kind === "tool_result") {
      const data = dataOf(event);
      const toolCallId = idOf(data);
      const run = toolCallId === undefined ? undefined : byCall.get(toolCallId);
      if (!run) continue;
      const agentId = childIdOf(data);
      if (agentId !== undefined) run.agentId = agentId;
      const nickname = nicknameOf(data);
      if (nickname !== undefined) run.nickname = nickname;
      if (data.isError === true) {
        const output = typeof data.output === "string" ? data.output : "";
        close(run, INTERRUPTED.test(output) ? "cancelled" : "failed", event.ts);
      } else if (codexSpawnOutput(data) !== undefined || data.async === true) {
        detached.add(run.toolCallId);
      } else {
        close(run, "completed", event.ts);
      }
    }
  }
  return runs;
}

/** Join each run to its child session, as the board does. See `attachSubagentSessions`. */
export function withSubagentSessions(runs: readonly SubagentRun[], children: readonly ChildRef[]): SubagentRun[] {
  return attachSubagentSessions(runs, children);
}

/** How long a run took, or has taken so far against `now`. `undefined` for an unreadable stamp. */
export function subagentDurationMs(run: Pick<SubagentRun, "startedAt" | "endedAt">, now: number = Date.now()): number | undefined {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt === undefined ? now : Date.parse(run.endedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return undefined;
  return Math.max(0, end - start);
}

/** The name a row leads with: Codex's nickname, else the agent type, else the tool. */
export function subagentName(run: Pick<SubagentRun, "nickname" | "agentType" | "tool">): string {
  return run.nickname ?? run.agentType ?? run.tool;
}
