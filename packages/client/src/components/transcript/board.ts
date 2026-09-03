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
 * - **Sub-agents are scoped to the current turn**, because a delegation that ran three turns ago is
 *   history and history is what the scrollback is for. The boundary is the last `user_message`, so
 *   a finished turn's sub-agents stay on the board while the session is idle: what just happened is
 *   the most useful thing the board can show once nothing is happening.
 *
 * **Not the `subagent_start` / `subagent_end` markers**, though they exist
 * (`crates/cadre-adapter/src/claude_tail/thread.rs`). `lane_change()` emits them on every *lane
 * switch* in the reconstructed thread, so a sub-agent that is still working "ends" the moment the
 * transcript interleaves one main-thread record. They are lane markers, not lifetimes. The spawn
 * call and its `tool_result` are a true start/end pair, they mean the same thing on the SDK and
 * mirror paths, and reading them needs no Rust change at all.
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

export interface AgentBoard {
  /** `undefined` for "this session has no plan", which is not the same as a plan with no entries. */
  plan?: BoardPlanEntry[];
  subagents: SubagentRow[];
}

/**
 * The mark in front of a plan entry, by `PlanEntryStatus`.
 *
 * A pending entry gets a space rather than a dot, so the three states differ by what is *inside*
 * the brackets and the brackets themselves line up — the list is scanned, not read. An open enum on
 * the wire, so an unrecognised status gets `?` rather than being coerced into one of the three.
 *
 * Here rather than in `parts.tsx` because the board and the scrollback draw the same checklist, and
 * two copies of a three-entry table is exactly how they come to disagree.
 */
export const PLAN_MARK: Record<string, string> = { completed: "x", in_progress: "~", pending: " " };

/**
 * How far along a plan is, as completed-over-total.
 *
 * One function because the summary appears twice — collapsed on the board and at the head of the
 * scrollback's `PlanPart` — and "how much is left?" must not have two answers.
 */
export function planProgress(entries: readonly { status: string }[]): { done: number; total: number } {
  return { done: entries.filter((entry) => entry.status === "completed").length, total: entries.length };
}

/**
 * The names the vendors give their delegation tools. Not CADRE concepts; they are what the wire
 * carries. Claude Code renamed `Task` to `Agent` in 2.1.x and both are matched, since a transcript
 * from before the rename still says the old one. `spawn_agent` is Codex's.
 */
const SPAWN_TOOLS = new Set(["Task", "Agent", "spawn_agent"]);
/** Codex ends a child explicitly; its `close_agent` names the child, not the spawn call. */
const CLOSE_TOOL = "close_agent";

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
function childIdOf(data: Record<string, unknown>): string | undefined {
  if (typeof data.agentId === "string" && data.agentId !== "") return data.agentId;
  const parsed = codexSpawnOutput(data);
  const id = parsed?.agent_id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** Codex's answer to `spawn_agent`, parsed, or `undefined` for any other result. */
function codexSpawnOutput(data: Record<string, unknown>): { agent_id?: unknown } | undefined {
  const output = typeof data.output === "string" ? data.output.trim() : "";
  // Trimmed first: a trailing newline on the tool's output is the ordinary case, and one that read
  // as "not JSON" closed the row on the spawn's answer - so the child fell off the strip while it ran.
  // (Raised by an independent review.)
  if (!output.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(output) as unknown;
    return typeof parsed === "object" && parsed !== null && "agent_id" in parsed ? (parsed as { agent_id?: unknown }) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The board's contents, or `{subagents: []}` with no plan when there is nothing to draw.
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
  const byId = new Map<string, SubagentRow>();

  for (const event of events) {
    const kind = event.event.kind;

    if (kind === "user_message") {
      // A new turn. The plan carries over; the sub-agents of the turn before it do not.
      subagents = [];
      byId.clear();
      continue;
    }

    if (kind === "plan") {
      const raw = dataOf(event).entries;
      if (Array.isArray(raw)) entries = raw;
      continue;
    }

    if (kind === "tool_call") {
      const data = dataOf(event);
      const input = typeof data.input === "object" && data.input !== null ? (data.input as Record<string, unknown>) : {};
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
        // Claude: the parent's one-line description of the delegation. Codex: the brief's first line.
        label: text(input.description) ?? text(input.subagent_type) ?? text(input.message) ?? text(data.title) ?? "subagent",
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
      const row = byId.get(toolCallId);
      // Every tool result passes through here, and all but the delegations miss — which is the
      // cheap way to avoid a second index of which ids were spawn calls.
      if (!row) continue;
      const agentId = childIdOf(data);
      if (agentId !== undefined) row.agentId = agentId;
      if (data.isError === true) {
        row.status = "failed";
        row.endedAt = event.ts;
      } else if (codexSpawnOutput(data) !== undefined) {
        // Codex answers a spawn with the child's id while the child runs on; the row stays open
        // until `close_agent` names it. Claude's result *is* the child's completion.
      } else {
        row.status = "done";
        row.endedAt = event.ts;
      }
    }
  }

  if (entries === undefined) return { subagents };
  const plan = entries.map((raw) => {
    const entry = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    return {
      content: text(entry.content, 200) ?? "",
      status: typeof entry.status === "string" && entry.status !== "" ? entry.status : "pending",
      priority: typeof entry.priority === "string" && entry.priority !== "" ? entry.priority : "medium",
    };
  });
  return { plan, subagents };
}

/** A child as the join needs it: its session, and the parent's call when the vendor recorded one. */
export interface ChildRef {
  sessionId: string;
  parentToolCallId?: string | undefined;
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
export function attachSubagentSessions(rows: readonly SubagentRow[], children: readonly ChildRef[]): SubagentRow[] {
  const known = new Set(children.map((child) => child.sessionId));
  const byCall = new Map<string, string>();
  for (const child of children) {
    if (child.parentToolCallId !== undefined) byCall.set(child.parentToolCallId, child.sessionId);
  }
  return rows.map((row) => {
    const named = row.agentId === undefined ? undefined : childSessionIds(row.agentId).find((id) => known.has(id));
    const sessionId = named ?? byCall.get(row.toolCallId);
    return sessionId === undefined ? row : { ...row, sessionId };
  });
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
    running: rows.some((row) => row.sessionId === child.sessionId && row.status === "running"),
  }));
}
