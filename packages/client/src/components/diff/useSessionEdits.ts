import { useContext } from "react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useOptionalSessionState } from "../../react/context.js";
import { joinHistory } from "../transcript/joinHistory.js";
import { sessionEdits, type SessionEdits } from "../../diff/fileEdits.js";
import { RoundHistoryContext, roundHistoryViewKey } from "../transcript/roundHistory.js";
import { joinRoundReviewEvents } from "../transcript/roundReview.js";
import { isSubagentEvent } from "../../store/subagents.js";

const NO_EVENTS: readonly SessionEventMsg[] = [];

interface LivePrefixEntry {
  byLive: WeakMap<readonly SessionEventMsg[], SessionEdits>;
  // WeakRefs so a long-lived primary key (such as `NO_EVENTS`) can never pin an old live array or
  // its computed edits after the store and React drop them.
  last?: {
    live: WeakRef<readonly SessionEventMsg[]>;
    structuralEnd: number;
    result: WeakRef<SessionEdits>;
  };
}

/**
 * The session's edits for these two event arrays, computed once however many components ask: the
 * Review tab and every turn card of the transcript read the same answer. Keyed on the arrays'
 * identity, which the store changes when events arrive; two-level WeakMaps avoid single-slot
 * thrashing when multiple sessions share `NO_EVENTS` and let GC reclaim old snapshots.
 */
const sessionCache = new WeakMap<readonly SessionEventMsg[], WeakMap<readonly SessionEventMsg[], SessionEdits>>();
const roundCache = new WeakMap<readonly SessionEventMsg[], LivePrefixEntry>();
const indexedReviewCache = new WeakMap<readonly SessionEventMsg[], LivePrefixEntry>();
const structuralEndCache = new WeakMap<readonly SessionEventMsg[], number>();

function isVisibleStructuralEvent(event: SessionEventMsg): boolean {
  if (isSubagentEvent(event)) return false;
  const kind = event.event.kind;
  return kind === "user_message" || kind === "tool_call" || kind === "tool_result";
}

/**
 * Index one past the last visible `user_message` / `tool_call` / `tool_result` in `live`.
 *
 * Trailing non-structural events (streaming `assistant_text`, `thinking`, `status`, `usage`, or
 * subagent events) cannot add, reorder, or alter any edit or prompt in `sessionEdits`, so sharing
 * the cached result across trailing appends avoids recomputing diffs and re-rendering turn cards
 * on every streaming chunk.
 */
function structuralPrefixEnd(live: readonly SessionEventMsg[]): number {
  if (live.length === 0) return 0;
  const cached = structuralEndCache.get(live);
  if (cached !== undefined) return cached;
  let end = 0;
  for (let i = live.length - 1; i >= 0; i--) {
    if (isVisibleStructuralEvent(live[i]!)) {
      end = i + 1;
      break;
    }
  }
  structuralEndCache.set(live, end);
  return end;
}

function samePrefix(a: readonly SessionEventMsg[], b: readonly SessionEventMsg[], len: number): boolean {
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function cachedByLivePrefix(
  cache: WeakMap<readonly SessionEventMsg[], LivePrefixEntry>,
  primary: readonly SessionEventMsg[],
  live: readonly SessionEventMsg[],
  compute: (structuralEnd: number) => SessionEdits,
): SessionEdits {
  let entry = cache.get(primary);
  const direct = entry?.byLive.get(live);
  if (direct !== undefined) return direct;
  if (entry === undefined) {
    entry = { byLive: new WeakMap() };
    cache.set(primary, entry);
  }
  const structuralEnd = structuralPrefixEnd(live);
  if (structuralEnd === 0) {
    let emptyResult = entry.byLive.get(NO_EVENTS);
    if (emptyResult === undefined) {
      emptyResult = compute(0);
      entry.byLive.set(NO_EVENTS, emptyResult);
    }
    if (live !== NO_EVENTS) entry.byLive.set(live, emptyResult);
    return emptyResult;
  }
  const last = entry.last;
  const prevLive = last?.live.deref();
  const prevResult = last?.result.deref();
  if (
    last !== undefined &&
    prevLive !== undefined &&
    prevResult !== undefined &&
    last.structuralEnd === structuralEnd &&
    samePrefix(live, prevLive, structuralEnd)
  ) {
    entry.byLive.set(live, prevResult);
    last.live = new WeakRef(live);
    return prevResult;
  }
  const result = compute(structuralEnd);
  entry.byLive.set(live, result);
  entry.last = { live: new WeakRef(live), structuralEnd, result: new WeakRef(result) };
  return result;
}

export function editsOfEvents(older: readonly SessionEventMsg[], live: readonly SessionEventMsg[]): SessionEdits {
  let byLive = sessionCache.get(older);
  const hit = byLive?.get(live);
  if (hit !== undefined) return hit;
  if (byLive === undefined) {
    byLive = new WeakMap();
    sessionCache.set(older, byLive);
  }
  const edits = sessionEdits(joinHistory(older as SessionEventMsg[], live as SessionEventMsg[]));
  byLive.set(live, edits);
  return edits;
}

const EMPTY_EDITS = editsOfEvents(NO_EVENTS, NO_EVENTS);

function visiblePrefix(events: readonly SessionEventMsg[], end: number): SessionEventMsg[] {
  const out: SessionEventMsg[] = [];
  for (let i = 0; i < end; i++) {
    const event = events[i]!;
    if (!isSubagentEvent(event)) out.push(event);
  }
  return out;
}

export function editsOfRoundEvents(events: readonly SessionEventMsg[], live: readonly SessionEventMsg[]): SessionEdits {
  return cachedByLivePrefix(roundCache, events, live, (structuralEnd) => {
    const visible = events.filter((event) => !isSubagentEvent(event));
    if (structuralEnd === 0) return sessionEdits(visible);
    const joined = joinRoundReviewEvents(visible, visiblePrefix(live, structuralEnd));
    const edits = sessionEdits(joined);
    const positions = new Map(visible.map((event, index) => [event, index]));
    const turnByPromptIndex: SessionEdits["turnByPromptIndex"] = new Map();
    for (const turn of edits.turns) {
      const prompt = turn.promptIndex === undefined ? undefined : joined[turn.promptIndex];
      const index = prompt === undefined ? undefined : positions.get(prompt);
      if (index !== undefined) turnByPromptIndex.set(index, { ...turn, promptIndex: index });
    }
    return { ...edits, turnByPromptIndex };
  });
}

/**
 * Edits for an indexed session read outside `RoundHistoryContext` (for example the Review tab),
 * cached per `(indexed, live)` structural prefix so opening or switching Review shares one diff.
 */
export function editsOfIndexedReviewEvents(indexed: readonly SessionEventMsg[], live: readonly SessionEventMsg[]): SessionEdits {
  return cachedByLivePrefix(indexedReviewCache, indexed, live, (structuralEnd) => {
    if (structuralEnd === 0) return sessionEdits(indexed);
    return sessionEdits(joinRoundReviewEvents(indexed, visiblePrefix(live, structuralEnd)));
  });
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
  const events = history?.events;
  // Subscribe once and return the WeakMap-cached `SessionEdits` directly so unrelated store
  // slices (e.g. `roundHistoryViews` while mounted inside `RoundHistoryContext`) and streaming
  // non-edit live events preserve object identity and skip re-rendering every turn card.
  const fromStore = useOptionalSessionState<SessionEdits | undefined>(
    (s) => {
      const live = s.transcripts.get(sessionId) ?? NO_EVENTS;
      if (events !== undefined) return editsOfRoundEvents(events, live);
      const indexed = s.roundHistoryViews.get(roundHistoryViewKey(s.active.contextId, sessionId));
      if (indexed !== undefined) return editsOfIndexedReviewEvents(indexed, live);
      const older = s.history.get(sessionId)?.events ?? NO_EVENTS;
      return editsOfEvents(older, live);
    },
    undefined,
  );
  return fromStore ?? (events !== undefined ? editsOfRoundEvents(events, NO_EVENTS) : EMPTY_EDITS);
}
