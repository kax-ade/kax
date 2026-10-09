import { OUT_OF_BAND_SEQ, type BranchPoint, type BranchSide, type SessionEventMsg } from "@cadre/protocol";

/**
 * Where a clicked message sits, in the terms `session.branch` names it by (#1027).
 *
 * A transcript message's id is `${sessionId}:${seq}:${partIndex}` (`convert.ts`'s `makeId`), and the
 * transcript is two `seq` spaces joined: history pages (transcript byte offsets) ahead of the live
 * ring (a counter) — see `joinHistory`. The daemon resolves a point against the vendor's transcript,
 * so it has to be told which space the `seq` came from, and only the client knows.
 *
 * The rule mirrors `joinHistory` exactly: a history event is on screen when it is older than the
 * oldest live event, and it comes first. So a `seq` found only among those kept history events is a
 * history point, and one found only in the ring is a live point.
 *
 * A `seq` **both** hold (they can coincide in a file's first kilobyte) is refused, not guessed. The
 * id's `partIndex` looks like it would decide it and does not: a history event that mints no message
 * of its own (a paired tool result, a suppressed status) leaves index 0 to the live one. A wrong
 * guess names a different turn, and the daemon would branch it; a refusal asks the reader to pick a
 * neighbouring message instead.
 */
export function branchPointFor(
  messageId: string,
  older: readonly SessionEventMsg[],
  live: readonly SessionEventMsg[],
  side: BranchSide,
  indexedHistory = false,
): BranchPoint | undefined {
  const parsed = parseMessageId(messageId);
  if (parsed === undefined) return undefined;
  const { seq } = parsed;
  if (seq < 0) return undefined;
  const boundary = oldestLiveStamp(live);
  const kept = indexedHistory || boundary === undefined ? older : older.filter((event) => event.ts < boundary);
  const inHistory = kept.some((event) => event.seq === seq);
  const inLive = live.some((event) => event.seq === seq);
  if (inHistory === inLive) return undefined;
  return { space: inHistory ? "history" : "live", seq, side };
}

/**
 * `${sessionId}:${seq}:${partIndex}` read back, or `undefined` for an id `makeId` did not mint.
 *
 * `cadre-time:${sessionId}:${seq}` too: a time divider is emitted just ahead of the event at `seq`,
 * and an agent run that opens with one keeps the divider's id, so it names that event.
 */
export function parseMessageId(messageId: string): { seq: number; partIndex: number } | undefined {
  if (messageId.startsWith("cadre-time:")) {
    const seq = Number(messageId.slice(messageId.lastIndexOf(":") + 1));
    return Number.isInteger(seq) ? { seq, partIndex: 0 } : undefined;
  }
  // The session id may itself contain colons, so read from the end.
  const parts = messageId.split(":");
  if (parts.length < 3) return undefined;
  const partIndex = Number(parts[parts.length - 1]);
  const seq = Number(parts[parts.length - 2]);
  if (!Number.isInteger(seq) || !Number.isInteger(partIndex)) return undefined;
  return { seq, partIndex };
}

/** `joinHistory`'s own boundary: the oldest `ts` among the live events that are in the stream. */
function oldestLiveStamp(live: readonly SessionEventMsg[]): string | undefined {
  let oldest: string | undefined;
  for (const event of live) {
    if (event.seq === OUT_OF_BAND_SEQ) continue;
    if (oldest === undefined || event.ts < oldest) oldest = event.ts;
  }
  return oldest;
}
