/**
 * Subagents, read off the roster.
 *
 * A subagent is a session whose summary names the session it was started from
 * (`parentSessionId` — `docs/superpowers/specs/2026-09-02-subagents-design.md`). It is a session in
 * every other respect, so there is no slice for it: everything these helpers answer is a filter over
 * `SessionState.sessions`, and every surface that lists subagents reads the same three functions so
 * they cannot disagree about which rows are children.
 */

import { SubagentData, type SessionEventMsg, type SessionSummary } from "@cadre/protocol";

/**
 * The `data` key an adapter tags a **subagent's** events with — its id (a Codex child thread, a
 * Claude agent). Mirrors `SUBAGENT_ID_KEY` in `crates/cadre-protocol/src/lifecycle.rs`.
 *
 * A live session's subagents stream on the parent's connection, so their commands and messages
 * arrive in the parent's event log. Tagged, they are the subagent's: the parent's transcript, its
 * agent board and its activity strip skip them, and a subagent panel reads exactly them.
 */
export const SUBAGENT_ID_KEY = "subagentId";

/** The subagent id this event belongs to, or `undefined` for the session's own events. */
export function subagentIdOf(event: SessionEventMsg): string | undefined {
  const data = event.event.data;
  if (typeof data !== "object" || data === null) return undefined;
  const id = (data as Record<string, unknown>)[SUBAGENT_ID_KEY];
  return typeof id === "string" ? id : undefined;
}

/**
 * The kinds a person answers. Tagged or not they stay the session's: whichever agent asked, the
 * session waits on the answer, so hiding one would leave a question nobody can see. The lifecycle
 * makes the same exception (`crates/cadre-protocol/src/lifecycle.rs`).
 */
const ANSWERABLE_KINDS: ReadonlySet<string> = new Set([
  "permission_request",
  "approval_resolved",
  "permission_withdrawn",
  "agent_question",
  "question_answered",
]);

/**
 * Whether this event is a subagent's work rather than the session's own — what the parent's
 * transcript, board and activity strip skip. A tagged approval is not: see {@link ANSWERABLE_KINDS}.
 */
export function isSubagentEvent(event: SessionEventMsg): boolean {
  return subagentIdOf(event) !== undefined && !ANSWERABLE_KINDS.has(event.event.kind);
}

/** Whether this session was started from another one. */
export function isSubagent(session: SessionSummary): boolean {
  return session.parentSessionId !== undefined;
}

/**
 * The subagents of one session, oldest first — the order they were started in, which is the order
 * a person reads a delegation list in. `startedAt` ties are broken by id so the order is stable
 * across renders.
 */
export function subagentsOf(sessions: Iterable<SessionSummary>, parentSessionId: string): SessionSummary[] {
  const children: SessionSummary[] = [];
  for (const session of sessions) {
    if (session.parentSessionId === parentSessionId) children.push(session);
  }
  return children.sort((a, b) => {
    if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? -1 : 1;
    return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
  });
}

/**
 * The sessions a top-level roster should list: everything that is not a subagent of something
 * **in the list**.
 *
 * A child is reached through its parent — the strip under the parent's board, the previewer's empty
 * page — so listing it beside the parent would show every delegation twice. But a child whose
 * parent is *not* here (evicted from the daemon's metadata, on a machine this roster does not hold)
 * has no other door, and hiding it would make a running process unreachable. So the test is the
 * parent's presence, not the field's.
 */
export function topLevelSessions(sessions: readonly SessionSummary[]): SessionSummary[] {
  const ids = new Set(sessions.map((session) => session.sessionId));
  return sessions.filter((session) => session.parentSessionId === undefined || !ids.has(session.parentSessionId));
}

/**
 * The session's subagents as the adapter reports them live: the newest `subagent` snapshot per
 * agent (#1034), indexed by the agent's id and by the parent's spawning call. Each snapshot is
 * complete, so the newest is all a reader needs; one that does not parse is skipped rather than
 * trusted.
 *
 * Cached on the events array, which the store replaces only when the transcript changes, so every
 * surface reading one parent shares one fold.
 */
export interface LiveSubagents {
  readonly byId: ReadonlyMap<string, SubagentData>;
  readonly byCall: ReadonlyMap<string, SubagentData>;
}

const liveCache = new WeakMap<readonly SessionEventMsg[], LiveSubagents>();

export function liveSubagents(events: readonly SessionEventMsg[]): LiveSubagents {
  const hit = liveCache.get(events);
  if (hit !== undefined) return hit;
  const byId = new Map<string, SubagentData>();
  for (const event of events) {
    if (event.event.kind !== "subagent") continue;
    const parsed = SubagentData.safeParse(event.event.data);
    if (parsed.success) byId.set(parsed.data.subagentId, parsed.data);
  }
  const byCall = new Map<string, SubagentData>();
  for (const live of byId.values()) {
    if (live.toolCallId !== undefined) byCall.set(live.toolCallId, live);
  }
  const value = { byId, byCall };
  liveCache.set(events, value);
  return value;
}

/** What a live subagent is doing now: its model-written summary, else the tool it last called. */
export function liveActivity(live: SubagentData): string | undefined {
  return live.summary ?? live.lastToolName;
}
