/**
 * "Waiting for N background agents to finish" — the row Claude CLI shows while agents it launched into
 * the background are still running.
 *
 * # Where the row lives, and why it is not a tool call
 *
 * It is not a tool call: no `Agent` call of the session produced it, the vendor's own CLI draws it as
 * a line of activity, and it must sit *after* the last message the same way the activity line does.
 * So it renders through the transcript's activity slot (an {@link ActivityLine} sibling), styled with
 * the tool row's markup — the muted monospace row, the status dot, the disclosure chevron — so a
 * reader cannot tell the two languages apart. The expansion is the same idea as a tool row's card.
 *
 * # Which agents count
 *
 * The adapter's `subagent` reports (#1054), not the transcript: a background agent is one whose
 * spawning call returned without waiting for it (`SubagentData.background`), which is exactly the
 * population the CLI's line names — a foreground agent blocks the turn that started it, so waiting on
 * it is not something a session does.
 *
 * **Ambient tasks do not count.** The vendor marks housekeeping it asks hosts to leave out of activity
 * indicators (`SubagentData.ambient`), and a row that says "waiting" over one is telling the reader to
 * wait for something nobody launched.
 *
 * The row is drawn while at least one such agent is `running`, and the agent disappears from it the
 * moment it ends — including when the session itself goes idle, because a background agent outlives
 * the turn that spawned it and the vendor keeps reporting it either way.
 */

import type { SessionEventMsg, SubagentData } from "@cadre/protocol";
import { SubagentData as SubagentDataSchema } from "@cadre/protocol";
import type { SubagentStatus } from "./board.js";

/** One background agent, as the row's expansion lists it. Untrusted model output throughout. */
export interface BackgroundAgent {
  readonly subagentId: string;
  readonly status: SubagentStatus | "cancelled";
  /** Its name, else its type, else what it was asked to do. */
  readonly name: string;
  /** The spawning call, when the report names one: what opens the agent's own tab. */
  readonly toolCallId?: string;
  /** A present-tense line about what it is doing now, when the vendor sends one. */
  readonly activity?: string;
  /** Tokens it has used, when reported. */
  readonly tokens?: number;
  /** How long it has run, in milliseconds, as the vendor reports it. */
  readonly durationMs?: number;
  readonly canStop?: boolean;
}

export interface BackgroundAgents {
  /** Every background agent the session started that has not finished: oldest first. */
  readonly running: readonly BackgroundAgent[];
  /**
   * Every background agent the session started, running or not, newest first — what the expansion
   * lists once the wait is over, so a row that is about to disappear still has something to say.
   */
  readonly all: readonly BackgroundAgent[];
}

const EMPTY: BackgroundAgents = { running: [], all: [] };

function nameOf(data: SubagentData): string {
  const line = data.summary ?? data.lastToolName;
  return data.name ?? data.agentType ?? data.description ?? line ?? data.subagentId;
}

/**
 * The statuses this build draws. `SubagentStatus` is an **open** enum, and a status this build does
 * not know is read as `running`: the row then keeps saying the session is waiting, which is the
 * honest answer when the vendor has named a state we cannot classify — and the alternative hides an
 * agent that may well still be working.
 */
const RUN_STATUSES: ReadonlySet<string> = new Set(["running", "completed", "failed", "cancelled"]);

function statusOf(status: string): SubagentStatus | "cancelled" {
  if (!RUN_STATUSES.has(status)) return "running";
  return status === "completed" ? "done" : (status as SubagentStatus | "cancelled");
}

function agentOf(data: SubagentData): BackgroundAgent {
  return {
    subagentId: data.subagentId,
    status: statusOf(data.status),
    name: nameOf(data),
    ...(data.toolCallId === undefined ? {} : { toolCallId: data.toolCallId }),
    ...(data.summary === undefined && data.lastToolName === undefined ? {} : { activity: data.summary ?? data.lastToolName }),
    ...(data.totalTokens === undefined ? {} : { tokens: data.totalTokens }),
    ...(data.durationMs === undefined ? {} : { durationMs: data.durationMs }),
    ...(data.canStop === undefined ? {} : { canStop: data.canStop }),
  };
}

/**
 * The session's background agents, from its newest report per agent. Empty when nothing is running:
 * the row exists to say the session is waiting, and with nothing to wait on there is nothing to say.
 *
 * A **report is a whole snapshot**, so the newest event per `subagentId` is the agent's current state
 * and older ones are superseded — which is why this keeps a map rather than counting events. A report
 * this build cannot parse is skipped rather than guessed at (`SubagentData` is versioned and open).
 */
export function backgroundAgents(events: readonly SessionEventMsg[]): BackgroundAgents {
  const byId = new Map<string, BackgroundAgent>();
  let exited = false;
  for (const event of events) {
    // The session's own end settles every agent it was waiting on: a process that exits without
    // reporting each agent's end must not leave the row saying the session is still waiting.
    if (event.event.kind === "status" && (event.event.data as { phase?: unknown } | null)?.phase === "exited") {
      exited = true;
      continue;
    }
    if (event.event.kind !== "subagent") continue;
    const parsed = SubagentDataSchema.safeParse(event.event.data);
    if (!parsed.success) continue;
    const data = parsed.data;
    // **Replaced, not filtered.** A report is the whole snapshot, so the newest one decides whether
    // this agent is the row's business at all: the vendor flips `ambient` and `background` mid-flight
    // (`ambient` on the housekeeping turns of an agent that is otherwise real work), and an agent
    // dropped from the map here would leave the row waiting for something nobody is running.
    if (data.background !== true || data.ambient === true) {
      byId.delete(data.subagentId);
      continue;
    }
    byId.set(data.subagentId, agentOf(data));
  }
  if (exited) return EMPTY;
  if (byId.size === 0) return EMPTY;
  const all = [...byId.values()].sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));
  const running = all.filter((agent) => agent.status === "running");
  // Nothing running means nothing to wait for, and the row goes: an expansion under a line that is
  // not there is not a thing this can draw.
  return running.length === 0 ? EMPTY : { running, all };
}
