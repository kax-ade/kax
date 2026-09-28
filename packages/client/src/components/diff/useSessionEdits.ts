import { useMemo } from "react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useOptionalSessionState } from "../../react/context.js";
import { joinHistory } from "../transcript/joinHistory.js";
import { sessionEdits, type SessionEdits } from "../../diff/fileEdits.js";

const NO_EVENTS: SessionEventMsg[] = [];

/**
 * The session's edits for these two event arrays, computed once however many components ask: the
 * Review tab and every turn card of the transcript read the same answer. Keyed on the arrays'
 * identity, which the store changes exactly when an event arrives.
 */
const sessionCache = new WeakMap<readonly SessionEventMsg[], { older: readonly SessionEventMsg[]; edits: SessionEdits }>();

export function editsOfEvents(older: readonly SessionEventMsg[], live: readonly SessionEventMsg[]): SessionEdits {
  const hit = sessionCache.get(live);
  if (hit && hit.older === older) return hit.edits;
  const edits = sessionEdits(joinHistory(older as SessionEventMsg[], live as SessionEventMsg[]));
  sessionCache.set(live, { older, edits });
  return edits;
}

/**
 * The session's edits, derived once per change of its events.
 *
 * Optional about the store: a transcript rendered with none behind it (an archive decrypted in the
 * page, a unit test of the thread) has no session to read, and its turn cards draw nothing rather
 * than throwing.
 */
export function useSessionEdits(sessionId: string): SessionEdits {
  const live = useOptionalSessionState((s) => s.transcripts.get(sessionId), undefined) ?? NO_EVENTS;
  const older = useOptionalSessionState((s) => s.history.get(sessionId)?.events, undefined) ?? NO_EVENTS;
  return useMemo(() => editsOfEvents(older, live), [older, live]);
}

