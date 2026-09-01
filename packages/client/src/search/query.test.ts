import { describe, it, expect } from "vitest";
import {
  parseQuery,
  planSearch,
  removeToken,
  replaceRange,
  resolveDateWord,
  tokenAtCaret,
  wordAtCaret,
  type ParsedQuery,
} from "./query.js";

/** Local midnight on 2026-08-20, whatever zone the test host runs in. */
const NOW = new Date(2026, 7, 20, 14, 30, 0).getTime();
const DAY = 86_400_000;
const midnight = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();

const roster = {
  machines: [
    { id: "m-studio", name: "studio" },
    { id: "m-laptop", name: "Laptop" },
    { id: "m-spare", name: "studio" },
  ],
  sessions: [
    { id: "s-1", name: "deploy the relay", machineId: "m-studio" },
    { id: "s-2", name: "refactor search", machineId: "m-laptop" },
  ],
  nowMs: NOW,
};

const plan = (input: string, over: Partial<typeof roster> = {}) =>
  planSearch(parseQuery(input), { ...roster, ...over });

describe("parseQuery", () => {
  it("keeps bare words as terms and reads known tokens", () => {
    const parsed = parseQuery("deploy machine:studio failed");
    expect(parsed.terms).toEqual(["deploy", "failed"]);
    expect(parsed.tokens).toHaveLength(1);
    expect(parsed.tokens[0]).toMatchObject({ key: "machine", value: "studio", text: "machine:studio" });
  });

  it("keeps a quoted phrase as one term, spaces and all", () => {
    expect(parseQuery('the "connection refused" error').terms).toEqual([
      "the",
      "connection refused",
      "error",
    ]);
  });

  it("does not read a token out of a quoted phrase", () => {
    const parsed = parseQuery('"machine:studio"');
    expect(parsed.tokens).toEqual([]);
    expect(parsed.terms).toEqual(["machine:studio"]);
  });

  it("accepts a quoted token value", () => {
    expect(parseQuery('in:"deploy the relay"').tokens[0]).toMatchObject({
      key: "in",
      value: "deploy the relay",
    });
  });

  it("degrades an unknown token to free text rather than erroring", () => {
    const parsed = parseQuery("todo:fix");
    expect(parsed.tokens).toEqual([]);
    expect(parsed.terms).toEqual(["todo:fix"]);
  });

  it("reports a token whose value is still being typed", () => {
    const parsed = parseQuery("machine:");
    expect(parsed.tokens[0]).toMatchObject({ key: "machine", value: "" });
    expect(parsed.terms).toEqual([]);
  });

  it("closes an unterminated quote at the end of the input", () => {
    expect(parseQuery('"still typing').terms).toEqual(["still typing"]);
  });

  it("records offsets into the original string, not the trimmed slice", () => {
    const input = "  deploy  machine:studio";
    const token = parseQuery(input).tokens[0]!;
    expect(input.slice(token.start, token.end)).toBe("machine:studio");
  });
});

describe("removeToken / replaceRange / tokenAtCaret", () => {
  it("removes the clicked chip, not an identical twin", () => {
    const input = "machine:studio deploy machine:studio";
    const second = parseQuery(input).tokens[1]!;
    expect(removeToken(input, second)).toBe("machine:studio deploy");
  });

  it("leaves one space after a completed token", () => {
    const input = "machine:stu";
    const token = parseQuery(input).tokens[0]!;
    expect(replaceRange(input, token.start, token.end, "machine:studio").text).toBe(
      "machine:studio ",
    );
  });

  /*
   * The two whitespace cases, and they are the same bug seen from both ends.
   *
   * Both functions used to normalise `\s{2,}` across the *whole* string, including the part in
   * front of the edit. A quoted phrase is one term whose interior spaces are what the user is
   * searching for, so completing a token - or removing an unrelated chip - silently rewrote a term
   * further up the query into a different search, and moved every offset after it.
   */
  it("leaves a quoted phrase alone when a later token is completed", () => {
    const input = '"deploy  the  relay" machine:stu';
    const token = parseQuery(input).tokens[0]!;

    const edited = replaceRange(input, token.start, token.end, "machine:studio");

    expect(edited.text).toBe('"deploy  the  relay" machine:studio ');
    // Immediately after what was written, and *not* one past it: the next character is the space
    // before whatever comes next. A caret computed by the caller from `token.start` would have been
    // two short here, because two spaces were eaten in front of it.
    expect(edited.caret).toBe(edited.text.indexOf("machine:studio") + "machine:studio".length);
    expect(edited.text.slice(edited.caret)).toBe(" ");
  });

  it("leaves a quoted phrase alone when another chip is removed", () => {
    const input = '"deploy  the  relay" machine:studio';
    const token = parseQuery(input).tokens[0]!;

    expect(removeToken(input, token)).toBe('"deploy  the  relay"');
  });

  it("finds the token under the caret, including an empty value", () => {
    expect(tokenAtCaret("deploy machine:", 15)).toMatchObject({ key: "machine", value: "" });
    expect(tokenAtCaret("deploy machine:studio", 3)).toBeUndefined();
  });

  /**
   * The word under the caret is what filters the search-options popup, and what an accepted option
   * replaces. Offsets rather than the text alone: `fr` becoming `from:` is an edit to a span, and a
   * caller given only the word would have to find it again - in a string that may contain it twice.
   */
  it("finds the word under the caret, and an empty one where there is no word", () => {
    expect(wordAtCaret("deploy the relay", 9)).toEqual({ text: "the", start: 7, end: 10 });
    // Both edges belong to the word: a caret that has just finished typing `fr` sits at its end,
    // and that is the caret every completion in this box is made from.
    expect(wordAtCaret("fr", 2)).toEqual({ text: "fr", start: 0, end: 2 });
    expect(wordAtCaret("fr", 0)).toEqual({ text: "fr", start: 0, end: 2 });
    // In whitespace, or in an empty box: an empty span at the caret, which is the span to write
    // into. Returning `undefined` here would only make every caller invent this same value.
    expect(wordAtCaret("deploy ", 7)).toEqual({ text: "", start: 7, end: 7 });
    expect(wordAtCaret("", 0)).toEqual({ text: "", start: 0, end: 0 });
  });
});

describe("resolveDateWord", () => {
  it("reads today and yesterday as local days", () => {
    expect(resolveDateWord("today", NOW)).toEqual({
      from: midnight(2026, 8, 20),
      to: midnight(2026, 8, 21),
    });
    expect(resolveDateWord("yesterday", NOW)).toEqual({
      from: midnight(2026, 8, 19),
      to: midnight(2026, 8, 20),
    });
  });

  it("reads an ISO day as that whole local day", () => {
    expect(resolveDateWord("2026-08-01", NOW)).toEqual({
      from: midnight(2026, 8, 1),
      to: midnight(2026, 8, 2),
    });
  });

  it("measures a relative word from now rather than rounding to midnight", () => {
    expect(resolveDateWord("7d", NOW)).toEqual({ from: NOW - 7 * DAY, to: NOW });
    expect(resolveDateWord("90m", NOW)).toEqual({ from: NOW - 90 * 60_000, to: NOW });
    expect(resolveDateWord("2w", NOW)).toEqual({ from: NOW - 14 * DAY, to: NOW });
  });

  it("keeps a day on its calendar boundaries when the local day is not 24 hours long", () => {
    // The zone is the bug, so the zone is what the test sets. 2026-03-08 is 23 hours long in New
    // York, and a span built by adding 86_400_000 ms therefore ends at 01:00 on the 9th: `during:`
    // would quietly return the first hour of the following day, and `yesterday` would begin an
    // hour before yesterday did.
    const before = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      // Asserted rather than assumed: a runtime that ignores the switch would otherwise let every
      // expectation below pass for the wrong reason.
      expect(midnight(2026, 3, 9) - midnight(2026, 3, 8)).toBe(23 * 3_600_000);

      const noonOnTheShortDay = new Date(2026, 2, 8, 12).getTime();
      expect(resolveDateWord("2026-03-08", noonOnTheShortDay)).toEqual({
        from: midnight(2026, 3, 8),
        to: midnight(2026, 3, 9),
      });
      expect(resolveDateWord("today", noonOnTheShortDay)).toEqual({
        from: midnight(2026, 3, 8),
        to: midnight(2026, 3, 9),
      });
      expect(resolveDateWord("yesterday", new Date(2026, 2, 9, 12).getTime())).toEqual({
        from: midnight(2026, 3, 8),
        to: midnight(2026, 3, 9),
      });
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("reads a four-digit year as that year, not as Date's nineteen-hundred-and-that", () => {
    // `new Date(99, 0, 1)` is 1999, and the month and the day round-trip cleanly out of it - so
    // only checking the year catches it. A `0099-01-01` that silently searched 1999 would come
    // back empty and read as "there is no history that old".
    const span = resolveDateWord("0099-01-01", NOW);
    expect(span).toBeDefined();
    expect(new Date(span!.from).getFullYear()).toBe(99);
  });

  it("rejects a rolled-over date instead of accepting Date's silent fixup", () => {
    expect(resolveDateWord("2026-02-31", NOW)).toBeUndefined();
    expect(resolveDateWord("2026-13-01", NOW)).toBeUndefined();
    expect(resolveDateWord("last tuesday", NOW)).toBeUndefined();
  });
});

describe("planSearch", () => {
  it("sends free text as terms and names no machine when none was asked for", () => {
    const result = plan("deploy failed");
    expect(result.command.terms).toEqual(["deploy", "failed"]);
    expect(result.machineIds).toBeUndefined();
    expect(result.empty).toBe(false);
  });

  it("resolves a machine name to its id, and repeats to an OR", () => {
    expect(plan("machine:studio machine:laptop").machineIds).toEqual([
      "m-studio",
      "m-spare",
      "m-laptop",
    ]);
  });

  it("lets an exact id win alone even when a name collides with it", () => {
    const result = plan("machine:m-studio", {
      machines: [{ id: "m-studio", name: "studio" }, { id: "m-other", name: "m-studio" }],
    });
    expect(result.machineIds).toEqual(["m-studio"]);
  });

  it("matches a machine by name prefix, for autocomplete's sake", () => {
    expect(plan("machine:stu").machineIds).toEqual(["m-studio", "m-spare"]);
  });

  it("resolves a session by substring of its name", () => {
    expect(plan("in:relay").command.sessionIds).toEqual(["s-1"]);
  });

  it("drops a name that resolves to nothing and says which token failed", () => {
    const result = plan("machine:nowhere deploy");
    expect(result.machineIds).toBeUndefined();
    expect(result.unresolved.map((entry) => [entry.token.text, entry.reason])).toEqual([
      ["machine:nowhere", "unknown-machine"],
    ]);
  });

  it("maps from:me to the user author class", () => {
    expect(plan("from:me").command.authors).toEqual(["user"]);
    expect(plan("from:assistant").command.authors).toEqual(["agent"]);
    expect(plan("from:tool from:system").command.authors).toEqual(["tool", "system"]);
  });

  it("reports an author outside the vocabulary", () => {
    const result = plan("from:banana");
    expect(result.command.authors).toBeUndefined();
    expect(result.unresolved[0]?.reason).toBe("bad-author");
  });

  it("checks has: against the protocol's list", () => {
    expect(plan("has:code has:error").command.has).toEqual(["code", "error"]);
    expect(plan("has:vibes").unresolved[0]?.reason).toBe("bad-has");
  });

  it("accepts any kind when the caller supplies no vocabulary, and checks it when it does", () => {
    expect(plan("kind:user_message").command.kinds).toEqual(["user_message"]);
    const checked = planSearch(parseQuery("kind:nope"), { ...roster, kinds: ["user_message"] });
    expect(checked.command.kinds).toBeUndefined();
    expect(checked.unresolved[0]?.reason).toBe("bad-kind");
  });

  it("includes the day named by after: and excludes the day named by before:", () => {
    const result = plan("after:2026-08-01 before:2026-08-10");
    expect(result.command.after).toBe(midnight(2026, 8, 1));
    expect(result.command.before).toBe(midnight(2026, 8, 10));
  });

  it("turns during: into both bounds of that day", () => {
    const result = plan("during:yesterday");
    expect(result.command.after).toBe(midnight(2026, 8, 19));
    expect(result.command.before).toBe(midnight(2026, 8, 20));
  });

  it("narrows rather than overwrites when a bound is named twice", () => {
    const result = plan("after:2026-08-01 after:2026-08-05 before:2026-08-20 before:2026-08-10");
    expect(result.command.after).toBe(midnight(2026, 8, 5));
    expect(result.command.before).toBe(midnight(2026, 8, 10));
  });

  it("reports an unreadable date and applies no bound", () => {
    const result = plan("after:soon");
    expect(result.command.after).toBeUndefined();
    expect(result.unresolved[0]?.reason).toBe("bad-date");
  });

  it("ignores a half-typed token entirely", () => {
    const result = plan("machine: from: deploy");
    expect(result.machineIds).toBeUndefined();
    expect(result.command.authors).toBeUndefined();
    expect(result.command.terms).toEqual(["deploy"]);
  });

  it("clamps the limit to the protocol's ceiling and floor", () => {
    expect(planSearch(parseQuery("x"), { ...roster, limit: 5000 }).command.limit).toBe(200);
    expect(planSearch(parseQuery("x"), { ...roster, limit: 0 }).command.limit).toBe(1);
    expect(plan("x").command.limit).toBe(50);
  });

  it("counts a filter-only query as a real search, and a blank one as empty", () => {
    expect(plan("from:me during:today").empty).toBe(false);
    expect(plan("   ").empty).toBe(true);
    expect(plan("machine:nowhere").empty).toBe(true);
  });

  it("omits every optional field when nothing set it", () => {
    const parsed: ParsedQuery = parseQuery("deploy");
    const result = planSearch(parsed, roster);
    expect(Object.keys(result.command).sort()).toEqual(["limit", "terms"]);
  });
});
