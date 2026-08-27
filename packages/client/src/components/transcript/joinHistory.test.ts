import { describe, expect, it } from "vitest";
import { OUT_OF_BAND_SEQ, type SessionEventMsg } from "@cadre/protocol";
import { joinHistory } from "./joinHistory.js";

/**
 * The seam between paged-in history and the live replay ring.
 *
 * The two overlap by construction: the first `session.history` page is the newest window of the
 * transcript, and the ring holds the events the tailer read out of that same window. Nothing shared
 * between their `seq` spaces can de-duplicate them, so the cut is by timestamp — see `joinHistory`.
 */

function event(seq: number, ts: string, text: string): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts, event: { kind: "user_message", data: { text } } };
}

const texts = (events: readonly SessionEventMsg[]): string[] =>
  events.map((e) => (e.event.data as { text: string }).text);

describe("joinHistory", () => {
  /**
   * **The overlap comes off.**
   *
   * The daemon's first page is read back from EOF, so it covers the same records the ring does.
   * Return `[...older, ...live]` from `joinHistory` and the reader sees "third" and "fourth" twice.
   */
  it("drops the part of a history page the live stream already covers", () => {
    const older = [
      event(0, "2026-08-20T10:00:00.000Z", "first"),
      event(400, "2026-08-20T10:01:00.000Z", "second"),
      event(800, "2026-08-20T10:02:00.000Z", "third"),
      event(1200, "2026-08-20T10:03:00.000Z", "fourth"),
    ];
    const live = [
      event(0, "2026-08-20T10:02:00.000Z", "third"),
      event(1, "2026-08-20T10:03:00.000Z", "fourth"),
    ];
    expect(texts(joinHistory(older, live))).toEqual(["first", "second", "third", "fourth"]);
  });

  /** A resumed conversation: weeks of transcript below a ring that starts at the resume. */
  it("keeps every history event that predates the live stream", () => {
    const older = [
      event(0, "2026-08-01T09:00:00.000Z", "last month"),
      event(500, "2026-08-01T09:30:00.000Z", "still last month"),
    ];
    const live = [event(0, "2026-08-20T10:00:00.000Z", "resumed today")];
    expect(texts(joinHistory(older, live))).toEqual(["last month", "still last month", "resumed today"]);
  });

  /**
   * **An out-of-band event must not decide the boundary.**
   *
   * A per-connection refusal is stamped with the clock at the moment it was refused and has no
   * position in the conversation. One at the front of the array would put the boundary at *now*, so
   * the whole overlap would be kept — which is the duplication this function removes. Drop the
   * `OUT_OF_BAND_SEQ` guard and this goes red.
   */
  it("ignores an out-of-band event when choosing where to cut", () => {
    const older = [
      event(0, "2026-08-20T10:00:00.000Z", "first"),
      event(400, "2026-08-20T10:02:00.000Z", "overlapping"),
    ];
    const live = [
      event(OUT_OF_BAND_SEQ, "2026-08-20T18:00:00.000Z", "observer role is read-only"),
      event(0, "2026-08-20T10:02:00.000Z", "overlapping"),
    ];
    expect(texts(joinHistory(older, live))).toEqual([
      "first",
      "observer role is read-only",
      "overlapping",
    ]);
  });

  /** Live events that are *all* out of band cannot duplicate anything, so nothing is cut. */
  it("cuts nothing when every live event is out of band", () => {
    const older = [event(0, "2026-08-20T10:00:00.000Z", "first")];
    const live = [event(OUT_OF_BAND_SEQ, "2026-08-20T09:00:00.000Z", "refused")];
    expect(texts(joinHistory(older, live))).toEqual(["first", "refused"]);
  });

  /**
   * Identity is preserved in both degenerate directions, because the transcript runtime memoizes
   * its whole conversion on this array's identity: a fresh array per render rebuilds the
   * conversation per render.
   */
  it("returns the input array itself when there is nothing to join", () => {
    const live = [event(0, "2026-08-20T10:00:00.000Z", "only live")];
    const older = [event(0, "2026-08-20T09:00:00.000Z", "only history")];
    expect(joinHistory([], live)).toBe(live);
    expect(joinHistory(older, [])).toBe(older);
    // And when the whole page was overlap, so nothing survived the cut.
    const overlap = [event(0, "2026-08-20T10:00:00.000Z", "only live")];
    expect(joinHistory(overlap, live)).toBe(live);
  });
});
