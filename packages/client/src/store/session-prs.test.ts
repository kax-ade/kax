import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { latestPr, prLabel, sessionPrs } from "./session-prs.js";

/** A `pr` event, as it arrives on the session's stream. */
function prEvent(seq: number, data: unknown, ts = "2026-09-30T10:00:00Z"): SessionEventMsg {
  return {
    type: "session.event",
    sessionId: "s-1",
    seq,
    ts,
    event: { kind: "pr", data },
  } as unknown as SessionEventMsg;
}

const full = { number: 1207, url: "https://github.com/o/r/pull/1207", repository: "o/r", vendorSessionId: "s" };

describe("sessionPrs", () => {
  it("reads pr events and ignores every other kind", () => {
    const events = [
      prEvent(1, full),
      { ...prEvent(2, {}), event: { kind: "assistant_text", data: { text: "hello" } } } as SessionEventMsg,
      prEvent(3, { number: 1208, repository: "o/r" }),
    ];
    expect(sessionPrs(events).map((p) => p.pr.number)).toEqual([1207, 1208]);
  });

  it("keeps them oldest first, by the order they arrive", () => {
    // The seq is the position, and the list is built by walking the events in order — so a
    // consumer gets a stable reading rather than one that depends on map iteration.
    const events = [prEvent(1, { number: 1 }), prEvent(5, { number: 2 }), prEvent(9, { number: 3 })];
    expect(sessionPrs(events).map((p) => p.pr.number)).toEqual([1, 2, 3]);
  });

  it("de-duplicates by number, keeping the first", () => {
    // A reconnect replays what the client missed, so the same event really does arrive twice —
    // and a list that grew a duplicate on every reconnect would be worse than useless.
    const events = [prEvent(1, full, "2026-09-30T10:00:00Z"), prEvent(1, full, "2026-09-30T10:00:00Z")];
    const list = sessionPrs(events);
    expect(list).toHaveLength(1);
    expect(list[0].at).toBe("2026-09-30T10:00:00Z");
  });

  it("keys a payload with no number by its seq, so it cannot collide with a numbered one", () => {
    const events = [prEvent(1, { number: 1 }), prEvent(2, { url: "https://github.com/o/r/pull/1" })];
    const list = sessionPrs(events);
    expect(list).toHaveLength(2);
    expect(list[1].pr.number).toBeUndefined();
    expect(list[1].pr.url).toBe("https://github.com/o/r/pull/1");
  });

  it("does not fold two repositories' PRs that share a number", () => {
    // **The defect an independent review caught.** Keying on the bare number collapsed `o/a#7`
    // and `o/b#7` into one entry, so a session that moved between checkouts silently lost a pull
    // request — and `latestPr` could return the wrong one. The repository qualifies the key.
    const events = [
      prEvent(1, { number: 7, repository: "o/a", url: "https://github.com/o/a/pull/7" }),
      prEvent(2, { number: 7, repository: "o/b", url: "https://github.com/o/b/pull/7" }),
    ];
    const list = sessionPrs(events);
    expect(list).toHaveLength(2);
    expect(list.map((p) => p.pr.repository)).toEqual(["o/a", "o/b"]);
    expect(latestPr(events)?.pr.repository).toBe("o/b");
  });

  it("does not fold a numbered PR together with an unnumbered one on the same seq", () => {
    // **Also from the review, and it was the comment that was wrong rather than the code being
    // obviously so.** The fallback key was the bare `seq`, so `{number: 2}` at seq 1 and an
    // unnumbered payload at seq 2 both keyed on `2` — the "cannot collide" claim was false until
    // the `seq:` prefix made the two key spaces disjoint.
    const events = [prEvent(1, { number: 2 }), prEvent(2, { url: "https://github.com/o/r/pull/3" })];
    const list = sessionPrs(events);
    expect(list).toHaveLength(2);
    expect(list[0].pr.number).toBe(2);
    expect(list[1].pr.number).toBeUndefined();
  });

  it("falls back to the URL when a number has no repository", () => {
    // **The second review's finding, and it is the first fix's own gap.** `repository` is optional
    // on the schema, so keying `repository#number` with an empty repository put two different PRs
    // numbered 7 back on the same key — the bug the first fix removed, reachable again through a
    // thinner payload. A URL names a PR uniquely, so it is the next best identity.
    const events = [
      prEvent(1, { number: 7, url: "https://github.com/o/a/pull/7" }),
      prEvent(2, { number: 7, url: "https://github.com/o/b/pull/7" }),
    ];
    const list = sessionPrs(events);
    expect(list).toHaveLength(2);
    expect(latestPr(events)?.pr.url).toBe("https://github.com/o/b/pull/7");
  });

  it("falls back to the sequence when a payload carries neither a number nor a URL", () => {
    // Nothing identifies the PR, so the only thing left is that these are *different events*. The
    // `seq:` prefix keeps that space disjoint from the numbered one.
    const events = [prEvent(5, { repository: "o/a" }), prEvent(6, { repository: "o/b" })];
    expect(sessionPrs(events)).toHaveLength(2);
    // And the same event twice is still one PR — the property de-duplication exists for.
    expect(sessionPrs([prEvent(7, {}), prEvent(7, {})])).toHaveLength(1);
  });

  it("still folds a genuine replay of the same PR", () => {
    // The reason de-duplication exists at all — a reconnect re-sends what the client missed. Both
    // of the keys above must remain *stable* for the same event, or the fix would trade one bug
    // for the other.
    const same = { number: 1207, repository: "o/r", url: "https://github.com/o/r/pull/1207" };
    expect(sessionPrs([prEvent(3, same), prEvent(3, same)])).toHaveLength(1);
    const unnumbered = { url: "https://github.com/o/r/pull/1" };
    expect(sessionPrs([prEvent(4, unnumbered), prEvent(4, unnumbered)])).toHaveLength(1);
  });

  it("skips a payload the schema refuses instead of throwing", () => {
    // One malformed line in a vendor transcript must not cost the whole list. `file:` is refused
    // by `PrData`'s scheme pin — see the schema, and the adapter test that pins the refusal.
    const events = [prEvent(1, { url: "file:///etc/passwd" }), prEvent(2, full)];
    expect(sessionPrs(events).map((p) => p.pr.number)).toEqual([1207]);
  });

  it("skips a payload that is not an object at all", () => {
    expect(sessionPrs([prEvent(1, "not-an-object"), prEvent(2, null), prEvent(3, full)])).toHaveLength(1);
  });

  it("is empty for a session that opened none, which is not an error", () => {
    expect(sessionPrs([])).toEqual([]);
    expect(latestPr([])).toBeUndefined();
  });
});

describe("latestPr", () => {
  it("is the last one, not the first", () => {
    const events = [prEvent(1, { number: 1 }), prEvent(2, { number: 2 }), prEvent(3, { number: 3 })];
    expect(latestPr(events)?.pr.number).toBe(3);
  });
});

describe("prLabel", () => {
  it("joins the repository and the number", () => {
    expect(prLabel({ number: 1053, repository: "AlayaGear/gear-cadre" })).toBe("AlayaGear/gear-cadre#1053");
  });

  it("falls back to whichever half is known", () => {
    expect(prLabel({ number: 7 })).toBe("#7");
    expect(prLabel({ repository: "o/r" })).toBe("o/r");
    expect(prLabel({ url: "https://github.com/o/r/pull/9" })).toBe("https://github.com/o/r/pull/9");
  });

  it("says something rather than nothing for a payload with no fields", () => {
    // A `pr-link` the vendor wrote with none of its four fields is still a PR that was opened.
    // An empty label would render as a blank row, which reads as a rendering bug.
    expect(prLabel({})).toBe("pull request");
  });
});
