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
 * - **Sub-agents are scoped to the current turn**, because a `Task` that ran three turns ago is
 *   history and history is what the scrollback is for. The boundary is the last `user_message`, so
 *   a finished turn's sub-agents stay on the board while the session is idle: what just happened is
 *   the most useful thing the board can show once nothing is happening.
 *
 * **Not the `subagent_start` / `subagent_end` markers**, though they exist
 * (`crates/cadre-adapter/src/claude_tail/thread.rs`). `lane_change()` emits them on every *lane
 * switch* in the reconstructed thread, so a sub-agent that is still working "ends" the moment the
 * transcript interleaves one main-thread record. They are lane markers, not lifetimes. The `Task`
 * call and its `tool_result` are a true start/end pair, they mean the same thing on the SDK and
 * mirror paths, and reading them needs no Rust change at all.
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
  /** When the `Task` call was made, for the elapsed reading. */
  startedAt: string;
  /** When its result arrived; absent while it is still running. */
  endedAt?: string;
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

/** The name Claude gives its delegation tool. Not a CADRE concept; it is what the wire carries. */
const TASK = "Task";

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
      if (data.name !== TASK) continue;
      const toolCallId = idOf(data);
      // Unpairable: no id means no result can ever be matched to it, so it would spin forever.
      if (toolCallId === undefined || byId.has(toolCallId)) continue;
      const input = typeof data.input === "object" && data.input !== null ? (data.input as Record<string, unknown>) : {};
      const row: SubagentRow = {
        toolCallId,
        label: text(input.description) ?? text(input.subagent_type) ?? text(data.title) ?? "subagent",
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
      // cheap way to avoid a second index of which ids were `Task` calls.
      if (!row) continue;
      row.status = data.isError === true ? "failed" : "done";
      row.endedAt = event.ts;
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
