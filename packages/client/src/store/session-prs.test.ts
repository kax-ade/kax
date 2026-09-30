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

const full = { number: 1207, url: "https://github.com/o/r/pull/1207", repository: "o/r", sessionId: "s" };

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
