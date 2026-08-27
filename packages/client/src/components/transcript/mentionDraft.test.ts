import { describe, expect, it } from "vitest";
import { appendMention, mentionToken, resolveDraftMentions, type PickedUser } from "./mentionDraft.js";

const bob: PickedUser = { userId: "u-2", name: "Bob", relayUrl: "https://relay.test" };
const cara: PickedUser = { userId: "u-9", name: "Cara", relayUrl: "https://relay.test" };

describe("mentionToken", () => {
  it("is the only spelling the resolver looks for", () => {
    expect(mentionToken("Bob Chen")).toBe("@Bob Chen");
  });
});

describe("appendMention", () => {
  it("adds a gap before the token when the draft needs one", () => {
    expect(appendMention("please look", "Bob")).toBe("please look @Bob ");
  });

  it("adds no leading gap to an empty draft", () => {
    expect(appendMention("", "Bob")).toBe("@Bob ");
  });

  it("does not double a gap the draft already ends with", () => {
    expect(appendMention("look ", "Bob")).toBe("look @Bob ");
  });

  it("leaves a trailing space, so picking twice does not join two names", () => {
    // "@Bob@Cara" would make the second token unfindable and the first name wrong.
    expect(appendMention(appendMention("", "Bob"), "Cara")).toBe("@Bob @Cara ");
  });
});

describe("resolveDraftMentions", () => {
  it("locates a picked person's token", () => {
    expect(resolveDraftMentions("@Bob can you look?", [bob])).toEqual([
      { userId: "u-2", name: "Bob", relayUrl: "https://relay.test", start: 0, len: 4 },
    ]);
  });

  it("drops a person whose token the writer deleted", () => {
    // The behaviour the whole locate-at-send-time design buys: the edit decides, not the pick. The
    // message then names nobody and goes to the agent, which is what deleting the name said.
    expect(resolveDraftMentions("never mind", [bob])).toEqual([]);
  });

  it("returns spans in text order regardless of pick order", () => {
    const refs = resolveDraftMentions("@Cara and @Bob", [bob, cara]);
    expect(refs.map((ref) => ref.userId)).toEqual(["u-9", "u-2"]);
  });

  it("yields one mention for somebody picked twice", () => {
    // The badge counts people owed an answer, not tokens.
    const refs = resolveDraftMentions("@Bob @Bob really", [bob, bob]);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.start).toBe(0);
  });

  it("does not let a short name match inside a longer one", () => {
    // "@Bob" occurs inside "@Bobby" at the same offset. Claiming it would give two overlapping spans
    // for two different people, and the daemon would drop the second.
    const bobby: PickedUser = { userId: "u-7", name: "Bobby", relayUrl: "https://relay.test" };
    const refs = resolveDraftMentions("@Bobby and @Bob", [bob, bobby]);
    const byUser = new Map(refs.map((ref) => [ref.userId, ref]));
    expect(byUser.get("u-7")).toMatchObject({ start: 0, len: 6 });
    expect(byUser.get("u-2")).toMatchObject({ start: 11, len: 4 });
  });

  it("counts offsets in scalar values, not UTF-16 units", () => {
    // "👋 " is 2 scalars but 3 UTF-16 units, so a raw `indexOf` result would be one too high and the
    // renderer would paint the link one character late. Only ever wrong on non-ASCII input.
    const refs = resolveDraftMentions("👋 @Bob", [bob]);
    expect(refs[0]?.start).toBe(2);
    expect(Array.from("👋 @Bob").slice(2, 6).join("")).toBe("@Bob");
  });

  it("handles a name containing spaces", () => {
    const chen: PickedUser = { userId: "u-3", name: "Bob Chen" };
    expect(resolveDraftMentions("hi @Bob Chen", [chen])).toEqual([
      { userId: "u-3", name: "Bob Chen", start: 3, len: 9 },
    ]);
  });

  it("omits relayUrl for a daemon-local identity rather than sending undefined", () => {
    const local: PickedUser = { userId: "u-5", name: "Dana" };
    expect(resolveDraftMentions("@Dana", [local])).toEqual([
      { userId: "u-5", name: "Dana", start: 0, len: 5 },
    ]);
  });

  it("returns nothing when nobody was picked", () => {
    expect(resolveDraftMentions("@Bob is not a mention here", [])).toEqual([]);
  });
});
