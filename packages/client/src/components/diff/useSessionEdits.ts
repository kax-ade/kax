import { useContext, useMemo } from "react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useOptionalSessionState } from "../../react/context.js";
import { joinHistory } from "../transcript/joinHistory.js";
import { sessionEdits, type SessionEdits } from "../../diff/fileEdits.js";
import { RoundHistoryContext, roundHistoryViewKey } from "../transcript/roundHistory.js";
import { joinRoundReviewEvents } from "../transcript/roundReview.js";
import { isSubagentEvent } from "../../store/subagents.js";

const NO_EVENTS: SessionEventMsg[] = [];

/**
 * The session's edits for these two event arrays, computed once however many components ask: the
 * Review tab and every turn card of the transcript read the same answer. Keyed on the arrays'
 * identity, which the store changes exactly when an event arrives.
 */
const sessionCache = new WeakMap<readonly SessionEventMsg[], { older: readonly SessionEventMsg[]; edits: SessionEdits }>();
// Indexed turn cards share both immutable arrays but mount separate hooks. Cache the
// expensive replay join and diff once without keeping old transcript snapshots alive.
const roundCache = new WeakMap<readonly SessionEventMsg[], WeakMap<readonly SessionEventMsg[], SessionEdits>>();

export function editsOfEvents(older: readonly SessionEventMsg[], live: readonly SessionEventMsg[]): SessionEdits {
  const hit = sessionCache.get(live);
  if (hit && hit.older === older) return hit.edits;
  const edits = sessionEdits(joinHistory(older as SessionEventMsg[], live as SessionEventMsg[]));
  sessionCache.set(live, { older, edits });
  return edits;
}

export function editsOfRoundEvents(events: readonly SessionEventMsg[], live: readonly SessionEventMsg[]): SessionEdits {
  let byLive = roundCache.get(events);
  const hit = byLive?.get(live);
  if (hit !== undefined) return hit;
  if (byLive === undefined) {
    byLive = new WeakMap();
    roundCache.set(events, byLive);
  }
  const visible = events.filter((event) => !isSubagentEvent(event));
  const joined = joinRoundReviewEvents(visible, live.filter((event) => !isSubagentEvent(event)));
  const edits = sessionEdits(joined);
  const positions = new Map(visible.map((event, index) => [event, index]));
  const turnByPromptIndex: SessionEdits["turnByPromptIndex"] = new Map();
  for (const turn of edits.turns) {
    const prompt = turn.promptIndex === undefined ? undefined : joined[turn.promptIndex];
    const index = prompt === undefined ? undefined : positions.get(prompt);
    if (index !== undefined) turnByPromptIndex.set(index, { ...turn, promptIndex: index });
  }
  const result = { ...edits, turnByPromptIndex };
  byLive.set(live, result);
  return result;
}

/**
 * The session's edits, derived once per change of its events.
 *
 * Optional about the store: a transcript rendered with none behind it (an archive decrypted in the
 * page, a unit test of the thread) has no session to read, and its turn cards draw nothing rather
 * than throwing.
 */
export function useSessionEdits(sessionId: string): SessionEdits {
  const history = useContext(RoundHistoryContext);
  const live = useOptionalSessionState((s) => s.transcripts.get(sessionId), undefined) ?? NO_EVENTS;
  const older = useOptionalSessionState((s) => s.history.get(sessionId)?.events, undefined) ?? NO_EVENTS;
  const indexed = useOptionalSessionState((s) => s.roundHistoryViews.get(roundHistoryViewKey(s.active.contextId, sessionId)), undefined);
  const events = history?.events;
  return useMemo(() => events !== undefined ? editsOfRoundEvents(events, live) : indexed !== undefined ?
    sessionEdits(joinRoundReviewEvents(indexed, live)) : editsOfEvents(older, live), [older, live, events, indexed]);
}
