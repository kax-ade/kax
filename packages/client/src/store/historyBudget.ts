/**
 * How much paged-in history the client holds in memory, and what it drops when it holds too much.
 *
 * # Why there is a budget at all
 *
 * `SessionState.history` used to be filled only by a reader scrolling to the top of a chat, which
 * bounded it by patience. The background reader (`Controller`'s history prefetch) reads every
 * attached session to its start without anybody scrolling, so the only bound left would be the size
 * of the transcripts — and those are not small. Measured over 527 Claude transcripts on one
 * developer machine (2026-10-20): median 0.84 MiB, p90 5.5 MiB, p95 8.1 MiB, p99 25 MiB, largest
 * 66 MiB, 1.28 GiB in total. A client with a dozen long chats open would hold hundreds of megabytes
 * of events that nobody is looking at.
 *
 * # Two bounds, and what each one is for
 *
 * - **Per session, {@link HISTORY_SESSION_MAX_BYTES}.** Sized to hold the whole of a p99 session,
 *   so in practice only the largest few per cent of chats stop short of their start. A session that
 *   reaches it is marked `capped`: nothing reads further back, the seam bar stays up, and the
 *   Summary's plan reader says history was not read to the start rather than claiming no plan.
 * - **Across sessions, {@link HISTORY_TOTAL_MAX_BYTES}.** Four full sessions. When a page takes the
 *   total over it, whole sessions are dropped, **least recently viewed first** (`viewedAt`, set when
 *   a panel opens the session) — but only sessions **no panel has open**, and never the one the page
 *   belongs to. A dropped session becomes a tombstone (`evicted`) so nothing fetches it straight
 *   back; opening it again clears the tombstone and the reading starts over.
 *
 *   **An open session is never evicted for another open session.** Doing so would empty a panel the
 *   reader is looking at, and scrolling it back would evict the next one: open chats taking turns
 *   to lose their history. When only open sessions remain to drop, the session being read is
 *   `capped` instead. The background reader also asks before each request whether there is room
 *   (`Controller`'s `historyRoomLeft`) and sends nothing once open sessions alone fill the total, so
 *   the overshoot is the one page already in flight (the daemon's 1 MiB default window), not one
 *   page per open chat.
 *
 * # What "bytes" means here
 *
 * The UTF-16 length of each event's JSON, summed as events are folded in. It is an approximation of
 * the retained heap — a JS string costs one or two bytes per code unit and the parsed object has its
 * own overhead — but it is proportional to it, cheap to compute once per event, and it is the same
 * unit the protocol's page budgets are written in. The budgets are generous enough that the error
 * does not change which sessions fit.
 *
 * The live stream (`SessionState.transcripts`) is not counted: the daemon's replay ring bounds what
 * an attach delivers (1000 events / 4 MiB) and what arrives afterwards is the conversation happening
 * now. Closing the last pane releases both the replay and paged history immediately.
 */

import type { SessionEventMsg } from "@cadre/protocol";
import type { SessionHistorySlice } from "./context.js";

/** The most paged-in history one session may hold. See the module comment for the measurement. */
export const HISTORY_SESSION_MAX_BYTES = 24 * 1024 * 1024;

/** The most paged-in history every session together may hold before the least recently viewed goes. */
export const HISTORY_TOTAL_MAX_BYTES = 96 * 1024 * 1024;

/** One event's share of a budget. Never throws: an unserialisable event costs nothing measurable. */
export function historyEventBytes(event: SessionEventMsg): number {
  try {
    return JSON.stringify(event)?.length ?? 0;
  } catch {
    return 0;
  }
}

/** The bytes a slice holds, `0` for one that predates the field. */
export function historySliceBytes(slice: SessionHistorySlice | undefined): number {
  return slice?.bytes ?? 0;
}

/**
 * The sessions to evict so `history` fits {@link HISTORY_TOTAL_MAX_BYTES}, least recently viewed
 * first, never `keep` and never a session in `open`. Pure, so the order is a table test rather than
 * something read off a store.
 *
 * `overBudget` is true when evicting every candidate still leaves the total over the limit — the
 * sessions left are open ones — and the caller caps `keep` rather than growing it further.
 */
export function historyEvictions(
  history: ReadonlyMap<string, SessionHistorySlice>,
  keep: string,
  limit: number = HISTORY_TOTAL_MAX_BYTES,
  open: ReadonlySet<string> = new Set(),
): { evict: string[]; overBudget: boolean } {
  let total = 0;
  for (const slice of history.values()) total += historySliceBytes(slice);
  if (total <= limit) return { evict: [], overBudget: false };
  const candidates = [...history]
    .filter(([sessionId, slice]) => sessionId !== keep && !open.has(sessionId) && historySliceBytes(slice) > 0)
    .sort(([, a], [, b]) => (a.viewedAt ?? 0) - (b.viewedAt ?? 0));
  const evict: string[] = [];
  for (const [sessionId, slice] of candidates) {
    if (total <= limit) break;
    evict.push(sessionId);
    total -= historySliceBytes(slice);
  }
  return { evict, overBudget: total > limit };
}

/** The tombstone an evicted session's slice becomes. See {@link SessionHistorySlice.evicted}. */
export function evictedHistorySlice(slice: SessionHistorySlice): SessionHistorySlice {
  return {
    events: [],
    hasMore: true,
    bytes: 0,
    evicted: true,
    ...(slice.viewedAt === undefined ? {} : { viewedAt: slice.viewedAt }),
  };
}
