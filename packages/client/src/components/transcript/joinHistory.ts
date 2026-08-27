import { OUT_OF_BAND_SEQ, type SessionEventMsg } from "@cadre/protocol";

/**
 * Paged-in history in front of the live stream, with the overlap between them removed.
 *
 * # Why there is an overlap at all
 *
 * The first `session.history` page is the newest window of the transcript — read back from EOF,
 * because the client has no cursor yet and nothing else it could name. But the live events it
 * already holds came from the *same* stretch of the same file: a mirror's tailer primes itself at
 * `size - 1 MiB` and hands what it reads to the replay ring, so the first page and the ring cover
 * very nearly the same records. Concatenated blindly, the reader sees the last few hundred lines of
 * the conversation twice.
 *
 * # Why the cut is by time and not by `seq`
 *
 * The two `seq` spaces are not comparable — history counts transcript bytes, the ring counts events
 * it emitted — so there is no shared key to de-duplicate on. There is a shared *clock*: since issue
 * #455 a replayed transcript line carries the vendor's own instant all the way to
 * `SessionEventMsg.ts` (`cadre-daemon`'s `on_emitted` prefers `NormalizedEvent::occurred_at` over
 * its own clock), and a history event carries the same stamp read from the same record. Both
 * sequences are in time order, and the live set is a *suffix* of the conversation — so "strictly
 * older than the oldest live event" is exactly the part of history the client does not already have.
 *
 * It holds for the cases that are not a mirror, too. A CADRE-spawned session's ring begins when the
 * session began and its events are stamped by the daemon's clock at that moment; the vendor was
 * writing the transcript at the same moment. A **resumed** conversation is the sharpest case and the
 * one this exists for: weeks of transcript below a ring that starts at the resume, and the cut lands
 * exactly there.
 *
 * **The residual, stated rather than absorbed:** a history event sharing its millisecond with the
 * oldest live event is dropped. That is the right way to be wrong — the live copy is the richer one
 * (it carries the daemon's own metadata) and a duplicated turn is more visible to a reader than a
 * missing one at a seam they are told about.
 *
 * # Identity
 *
 * Returns `live` itself when there is nothing older, so the overwhelmingly common case allocates
 * nothing: the transcript runtime memoizes its whole conversion on this array's identity.
 */
export function joinHistory(
  older: readonly SessionEventMsg[],
  live: readonly SessionEventMsg[],
): readonly SessionEventMsg[] {
  if (older.length === 0) return live;
  if (live.length === 0) return older;
  const boundary = oldestLiveStamp(live);
  // No stamp to cut on means every live event is out of band, so none of them is part of the
  // ordered stream and none of them can be a duplicate of anything in history.
  const kept = boundary === undefined ? older : older.filter((event) => event.ts < boundary);
  return kept.length === 0 ? live : [...kept, ...live];
}

/**
 * The oldest `ts` among the live events that are **part of the stream**.
 *
 * `OUT_OF_BAND_SEQ` events are excluded, and that exclusion is load-bearing rather than tidy: a
 * per-connection refusal is stamped with the clock at the moment it was refused and has no position
 * in the conversation at all (`events.ts` says so). One of those sitting at the front of the array
 * would put the boundary at *now*, and the cut would then keep the whole of history — which is the
 * duplication this function exists to remove.
 *
 * A minimum rather than `live[0].ts`, because the array is ordered by `seq` and the question is
 * about time. For the ring the two agree; taking the minimum costs one pass and does not have to
 * assume they always will.
 */
function oldestLiveStamp(live: readonly SessionEventMsg[]): string | undefined {
  let oldest: string | undefined;
  for (const event of live) {
    if (event.seq === OUT_OF_BAND_SEQ) continue;
    if (oldest === undefined || event.ts < oldest) oldest = event.ts;
  }
  return oldest;
}
