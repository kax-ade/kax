/**
 * A session's pull requests, read off its own event stream.
 *
 * A `pr` event is what an adapter emits when the vendor's transcript records that this session
 * opened a pull request — Claude's `pr-link` record, whose `{sessionId, prNumber, prUrl,
 * prRepository}` the normalizer used to **discard**. See `EventKind`'s `pr` member for why that was
 * wrong and what it costs to keep.
 *
 * # Why a function and not a store slice
 *
 * The events are already in the session's log and already replay to a late joiner, so a second copy
 * of them in a store slice would be a second thing to keep in step — and the one place that reads
 * this (the Summary card's git section, and the git plugin through the data API) wants the set for
 * **one** session, not every session's.
 *
 * # Why the schema is applied here rather than trusted
 *
 * `data` is `unknown` on the wire, and this payload is vendor-written text off a disk. `PrData`
 * is the same schema the daemon and any plugin parse with, so applying it here is what makes the
 * three agree about what a usable PR is — in particular that `url`, when present, is `http`/`https`
 * and not a scheme a click would hand to another handler.
 */

import { PrData, type PrData as Pr, type SessionEventMsg } from "@cadre/protocol";

/** One pull request a session opened, with the event it came from. */
export interface SessionPr {
  /** The PR itself, as the schema validated it. */
  pr: Pr;
  /** The `seq` of the event, which is what a consumer keys or de-duplicates on. */
  seq: number;
  /** When the event was logged, for ordering and display. */
  at: string;
}

/**
 * Every pull request this session opened, oldest first.
 *
 * **Oldest first, and de-duplicated by number.** A window can replay the same event — the daemon's
 * ring is per connection and a reconnect re-sends what the client missed — so the same `pr-link`
 * can arrive twice, and a list that grew a duplicate on every reconnect would be worse than
 * useless. The first occurrence wins, which keeps the position stable: a late replay of an old
 * event does not reorder a list a person is reading.
 *
 * A `pr` event whose payload the schema refuses is **skipped**, not thrown on: one malformed line
 * in a vendor transcript must not cost the whole list. There is no way to surface it here, which is
 * the accepted cost — the schema's refusal is itself the signal, and a consumer that needs to see
 * it reads the raw event.
 */
export function sessionPrs(events: readonly SessionEventMsg[]): SessionPr[] {
  const out: SessionPr[] = [];
  const seen = new Set<number>();
  for (const event of events) {
    if (event.event.kind !== "pr") continue;
    const parsed = PrData.safeParse(event.event.data);
    if (!parsed.success) continue;
    // A payload with no number at all is still a PR (`number` is optional on the schema): the
    // vendor recorded one and did not say which, and dropping it would hide a fact. It is keyed
    // by `seq` instead, so it cannot collide with a numbered one or with itself on a replay.
    const key = parsed.data.number ?? event.seq;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ pr: parsed.data, seq: event.seq, at: event.ts });
  }
  return out;
}

/**
 * The newest pull request, or `undefined` when the session has opened none.
 *
 * What a card renders when it has room for one line: the session's most recent PR is almost always
 * the one being asked about. Absence is **not** an error and not a loading state — it means this
 * session has not opened a PR, which is true of most sessions.
 */
export function latestPr(events: readonly SessionEventMsg[]): SessionPr | undefined {
  const all = sessionPrs(events);
  return all.length === 0 ? undefined : all[all.length - 1];
}

/**
 * The text a row shows for a PR: `owner/repo#1053`, or whichever half is known.
 *
 * Here rather than in a component because the two consumers already planned — the Summary card and
 * the git plugin — draw the same string, and two spellings of `#1053` is a defect nobody notices
 * until they sit side by side.
 */
export function prLabel(pr: Pr): string {
  const number = pr.number === undefined ? undefined : `#${pr.number}`;
  if (pr.repository !== undefined && number !== undefined) return `${pr.repository}${number}`;
  return pr.repository ?? number ?? pr.url ?? "pull request";
}
