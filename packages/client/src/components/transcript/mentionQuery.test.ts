import { describe, expect, it } from "vitest";
import {
  findMentionQuery,
  matchPeople,
  replaceMentionQuery,
  type MentionCandidate,
} from "./mentionQuery.js";

const PEOPLE: MentionCandidate[] = [
  { userId: "u-bob", name: "Bob Chen", online: true },
  { userId: "u-cara", name: "Cara", online: true },
  { userId: "u-rob", name: "Robot Ops", online: false },
];

describe("findMentionQuery", () => {
  it("finds an empty query the moment @ is typed", () => {
    expect(findMentionQuery("@", 1)).toEqual({ start: 0, query: "" });
  });

  it("finds what has been typed after the @", () => {
    expect(findMentionQuery("hey @bo", 7)).toEqual({ start: 4, query: "bo" });
  });

  it("allows spaces, so a two-word name is reachable", () => {
    // "Bob Chen" is unreachable if the first space ends the search.
    expect(findMentionQuery("@Bob Ch", 7)).toEqual({ start: 0, query: "Bob Ch" });
  });

  it("ignores an @ inside a word, so an email address is not a mention", () => {
    // The same rule the daemon's picker-only decision rests on: `ops@example.com` must stay text.
    expect(findMentionQuery("ping ops@example.com", 20)).toBeUndefined();
  });

  it("ignores an @ that follows a non-space character even at the start", () => {
    expect(findMentionQuery("x@y", 3)).toBeUndefined();
  });

  it("stops at a newline, because a mention cannot span lines", () => {
    expect(findMentionQuery("@Bob\nsecond line", 16)).toBeUndefined();
  });

  it("takes the nearest @ when there are two", () => {
    // The first is already a finished mention; the caret is inside the second.
    expect(findMentionQuery("@Bob and @Ca", 12)).toEqual({ start: 9, query: "Ca" });
  });

  it("reads the caret rather than the end of the text", () => {
    // Caret parked mid-draft: the query is what precedes it, not the whole string.
    expect(findMentionQuery("@Bo trailing words", 3)).toEqual({ start: 0, query: "Bo" });
  });

  it("is undefined with no @ at all, and for an out-of-range caret", () => {
    expect(findMentionQuery("nothing here", 12)).toBeUndefined();
    expect(findMentionQuery("@Bob", 99)).toBeUndefined();
    expect(findMentionQuery("@Bob", -1)).toBeUndefined();
  });
});

describe("matchPeople", () => {
  it("offers everybody for an empty query", () => {
    expect(matchPeople("", PEOPLE)).toHaveLength(3);
  });

  it("ranks a prefix match above a substring one", () => {
    // Typing `@rob` should reach "Robot Ops" before "Bob Chen", which merely contains it.
    expect(matchPeople("rob", PEOPLE).map((p) => p.userId)).toEqual(["u-rob"]);
    expect(matchPeople("ob", PEOPLE).map((p) => p.userId)).toEqual(["u-bob", "u-rob"]);
  });

  it("is case-insensitive", () => {
    expect(matchPeople("BOB", PEOPLE).map((p) => p.userId)).toEqual(["u-bob"]);
  });

  it("matches across a space in the name", () => {
    expect(matchPeople("bob ch", PEOPLE).map((p) => p.userId)).toEqual(["u-bob"]);
  });

  it("stops matching once a complete name is followed by a space", () => {
    /*
      The bug the screenshot showed. `@r1b ` -- the space typed by hand, no selection made -- kept
      matching `r1b`, because the query was trimmed before comparing. So the menu sat open over a
      mention the reader had already finished writing.

      A trailing space may only continue a query when some candidate's name *actually* continues
      that way: `@Cara ` is finished, while `@Bob ` is still on its way to "Bob Chen".
    */
    const solo: MentionCandidate[] = [{ userId: "u-r1b", name: "r1b", online: true }];
    expect(matchPeople("r1b ", solo)).toEqual([]);
    // ...but a two-word name is still reachable across its own space.
    expect(matchPeople("Bob ", PEOPLE).map((p) => p.userId)).toEqual(["u-bob"]);
  });

  it("treats an all-whitespace query as no query at all", () => {
    // `@` then a space. Offering everyone whose name merely contains a space would be arbitrary.
    expect(matchPeople(" ", PEOPLE)).toHaveLength(3);
  });

  it("returns nothing once the query stops naming anybody", () => {
    // **The signal that closes the menu.** It is what keeps a space-tolerant query from swallowing
    // a sentence: `@Bob ` still matches, `@Bob can` does not.
    expect(matchPeople("bob can you", PEOPLE)).toEqual([]);
  });

  it("does not mutate the caller's list", () => {
    const people = [...PEOPLE];
    matchPeople("ob", people);
    expect(people).toHaveLength(3);
  });
});

describe("replaceMentionQuery", () => {
  it("swaps the typed run for the name and lands the caret after a space", () => {
    const found = { start: 0, query: "Bo" };
    expect(replaceMentionQuery("@Bo", found, 3, "Bob Chen")).toEqual({
      text: "@Bob Chen ",
      caret: 10,
    });
  });

  it("keeps the text that follows, and adds no space before punctuation", () => {
    // `hey @Cara , look` is what a naive always-add-a-space rule produces, and it is what a person
    // then has to go back and delete.
    const found = { start: 4, query: "Ca" };
    expect(replaceMentionQuery("hey @Ca, look", found, 7, "Cara")).toEqual({
      text: "hey @Cara, look",
      // Just after the name, before the comma -- no space was inserted, so none is skipped over.
      caret: 9,
    });
  });

  it("adds no second space when one already follows", () => {
    const found = { start: 0, query: "Bo" };
    const out = replaceMentionQuery("@Bo rest", found, 3, "Bob Chen");
    expect(out.text).toBe("@Bob Chen rest");
    // Caret sits before the existing space, so the next word is still a new word.
    expect(out.text.slice(out.caret)).toBe(" rest");
  });

  it("leaves two picked names findable at send time", () => {
    // `resolveDraftMentions` looks for `@` + the exact name, so `@Bob@Cara` would lose the second.
    const first = replaceMentionQuery("@Bo", { start: 0, query: "Bo" }, 3, "Bob Chen");
    const second = replaceMentionQuery(
      `${first.text}@Ca`,
      { start: first.text.length, query: "Ca" },
      first.text.length + 3,
      "Cara",
    );
    expect(second.text).toBe("@Bob Chen @Cara ");
  });
});
