import { describe, expect, it } from "vitest";
import { MentionRef, mentionSlice, spansOverlap, usableMentions } from "./mentions.js";

const ref = (over: Partial<MentionRef> = {}): MentionRef =>
  MentionRef.parse({ userId: "u-2", name: "Bob", start: 0, len: 4, ...over });

describe("MentionRef", () => {
  it("round-trips a relay-scoped mention", () => {
    const parsed = MentionRef.parse({
      userId: "u-2", name: "Bob Chen", relayUrl: "https://relay.test", start: 3, len: 9,
    });
    expect(parsed).toEqual({
      userId: "u-2", name: "Bob Chen", relayUrl: "https://relay.test", start: 3, len: 9,
    });
  });

  it("leaves relayUrl absent for a daemon-local identity", () => {
    expect(MentionRef.parse({ userId: "u-2", name: "Bob", start: 0, len: 4 }).relayUrl)
      .toBeUndefined();
  });

  it("refuses a zero-length span", () => {
    // A mention covering nothing has nowhere to paint a live name, so it is not a mention.
    expect(() => MentionRef.parse({ userId: "u-2", name: "Bob", start: 0, len: 0 })).toThrow();
  });

  it("refuses a negative start", () => {
    expect(() => MentionRef.parse({ userId: "u-2", name: "Bob", start: -1, len: 4 })).toThrow();
  });
});

describe("spansOverlap", () => {
  it("is false for spans that merely touch", () => {
    // [0,4) and [4,8) share no character. Treating adjacency as overlap would drop the second of
    // two mentions typed back to back, which is an ordinary thing to type.
    expect(spansOverlap(ref({ start: 0, len: 4 }), ref({ start: 4, len: 4 }))).toBe(false);
  });

  it("is true for a one-character intersection, in both argument orders", () => {
    const a = ref({ start: 0, len: 5 });
    const b = ref({ start: 4, len: 5 });
    expect(spansOverlap(a, b)).toBe(true);
    expect(spansOverlap(b, a)).toBe(true);
  });
});

describe("usableMentions", () => {
  it("keeps a well-formed mention", () => {
    const text = "@Bob can you look?";
    expect(usableMentions(text, [ref({ start: 0, len: 4 })])).toHaveLength(1);
  });

  it("drops a span that runs past the end of the text", () => {
    expect(usableMentions("@Bob", [ref({ start: 0, len: 40 })])).toEqual([]);
  });

  it("counts scalar values, not UTF-16 units, when bounding a span", () => {
    // "👋 @Bob" is 6 scalar values but 7 UTF-16 units, because the wave is a surrogate pair. The
    // "@Bob" run is [2, 6). A bound written against `text.length` reads 7 and so accepts [2, 7),
    // which is one past the end — the bug MentionOffset exists to prevent.
    const text = "👋 @Bob";
    expect(Array.from(text).length).toBe(6);
    expect(text.length).toBe(7);
    expect(usableMentions(text, [ref({ start: 2, len: 4 })])).toHaveLength(1);
    expect(usableMentions(text, [ref({ start: 2, len: 5 })])).toEqual([]);
  });

  it("drops an unauthorised mention but keeps its neighbours", () => {
    const text = "@Bob and @Cara";
    const kept = usableMentions(
      text,
      [ref({ userId: "u-2", start: 0, len: 4 }), ref({ userId: "u-9", name: "Cara", start: 9, len: 5 })],
      (userId) => userId === "u-2",
    );
    expect(kept.map((m) => m.userId)).toEqual(["u-2"]);
  });

  it("drops the later of two overlapping spans and returns span order", () => {
    const text = "@Bob can you look?";
    const kept = usableMentions(text, [
      ref({ userId: "u-9", start: 2, len: 4 }),
      ref({ userId: "u-2", start: 0, len: 4 }),
    ]);
    expect(kept.map((m) => m.userId)).toEqual(["u-2"]);
  });

  it("returns empty when every mention is unauthorised", () => {
    // The caller reads this as "mentions nobody" and sends the message to the agent. A held message
    // whose every mention was refused would be a message nobody ever receives.
    expect(usableMentions("@Bob", [ref()], () => false)).toEqual([]);
  });

  it("does not mutate the caller's array", () => {
    const mentions = [ref({ start: 9, len: 5 }), ref({ start: 0, len: 4 })];
    usableMentions("@Bob and @Cara", mentions);
    expect(mentions[0]?.start).toBe(9);
  });
});

describe("mentionSlice", () => {
  it("slices by scalar value, so an earlier emoji does not shift the answer", () => {
    const text = "👋 @Bob can you look?";
    expect(mentionSlice(text, ref({ start: 2, len: 4 }))).toBe("@Bob");
  });
});
