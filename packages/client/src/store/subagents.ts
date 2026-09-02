/**
 * Subagents, read off the roster.
 *
 * A subagent is a session whose summary names the session it was started from
 * (`parentSessionId` — `docs/superpowers/specs/2026-09-02-subagents-design.md`). It is a session in
 * every other respect, so there is no slice for it: everything these helpers answer is a filter over
 * `SessionState.sessions`, and every surface that lists subagents reads the same three functions so
 * they cannot disagree about which rows are children.
 */

import type { SessionSummary } from "@cadre/protocol";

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
