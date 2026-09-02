import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { buildArtifact } from "./build.js";
import { collectSchemas, emit } from "./emit.js";

describe("schema emission", () => {
  it("finds every exported zod schema in the barrel", async () => {
    const schemas = await collectSchemas();
    expect(Object.keys(schemas).length).toBe(377);
  });

  it("converts all of them without throwing", async () => {
    const schemas = await collectSchemas();
    const { artifact, failures } = emit(schemas, { variant: "permissive" });
    expect(failures).toEqual([]);
    expect(Object.keys(artifact.$defs)).toHaveLength(377);
  });

  /**
   * README.md quotes both censuses in prose, and prose is the one thing in this directory
   * nothing else checks. It drifted: the barrel grew 270 → 272 → 273 across `4dcb387`,
   * `950d23a` and `78d54d3` while every sentence in the README still said 270 exported
   * schemas and 279 `$defs`, so §3 of the migration tracker (#91) reasoned about "4 of 279"
   * against a number that had been wrong for days.
   *
   * Deliberately narrow. It fences *numbers adjacent to a census noun*, not sentences: a
   * reword that keeps the shape "N `$defs`" stays covered, and one that abandons the shape
   * simply stops being fenced rather than failing a test nobody can satisfy. Anything else
   * would make every edit to this document an exercise in appeasing a regex.
   *
   * Narrow is not the same as vacuous, and the difference is the `matched` floor. Comparing
   * only the numbers a pattern happens to find means a document that stopped quoting the
   * census at all — reworded, or with the paragraphs deleted — produces no mismatches and
   * passes. Each rule therefore has to hit something.
   *
   * One hole this had, and why the fix is a *digit* rather than a better regex: gap 7's
   * `x-open-enum` census was written "Seven `$defs` carry the marker today" at `5577f54`, when
   * seven was right. `43ed236` added `SessionActivityState` and `StopReason`, `60aea40` added
   * `PermissionWithdrawalCause`, and the sentence still said seven — invisible to every rule
   * here, because a number spelled as an English word cannot match `(\d+)`. Teaching the fence
   * to read number words would be the wrong repair: it makes the regex the hard part and still
   * misses the next spelling. Censuses in this document are written as digits so that the
   * cheapest possible fence can see them, and this one is fenced by *name* as well as by count,
   * since renaming a marked `$def` leaves the count untouched.
   */
  it("README quotes the censuses it actually measures", async () => {
    const exported = Object.keys(await collectSchemas()).length;
    const artifact = await buildArtifact("permissive");
    const defs = Object.keys(artifact.$defs).length;
    const marked = Object.entries(artifact.$defs)
      .filter(([, def]) => (def as Record<string, unknown>)["x-open-enum"] !== undefined)
      .map(([name]) => name)
      .sort();

    // Line wraps put a newline between the number and its noun in three places.
    const prose = (
      await readFile(new URL("./README.md", import.meta.url), "utf8")
    ).replace(/\s+/g, " ");

    const wrong: string[] = [];
    const check = (pattern: RegExp, want: number) => {
      let matched = 0;
      for (const match of prose.matchAll(pattern)) {
        matched += 1;
        const got = Number(match[1]);
        if (got !== want) wrong.push(`"${match[0].trim()}" should say ${want}`);
      }
      if (matched === 0) wrong.push(`nothing in README.md matches ${pattern}; it quoted ${want}`);
    };
    // Two sub-censuses count a *subset* of the `$defs` rather than all of them, so each is
    // excluded from the general rule by a lookahead and fenced separately rather than left out.
    check(/(\d+) (?:`\$defs`(?! emitted pre-hoist| carry the marker)|definitions)/g, defs);
    check(/artifact has (\d+)/g, defs);
    check(/(\d+) `\$defs` emitted pre-hoist/g, exported);
    check(/(\d+) (?:exported zod schemas|zod parsers)/g, exported);
    check(/(\d+) are the barrel's exported zod schemas/g, exported);
    check(/across all (\d+) schemas/g, exported);
    check(/(\d+) `\$defs` carry the marker/g, marked.length);

    // The count alone would pass a rename, which is the drift least likely to be noticed: gap 7's
    // paragraph names each marked `$def`, and a reader trusts that list to be the artifact's.
    //
    // `matchAll`, not `match`, and every occurrence is compared rather than the first. A second
    // census sentence carrying the right count and a stale name would otherwise be invisible —
    // the count rule above accepts it and the first sentence satisfies the comparison.
    //
    // Names are read as whole backtick contents rather than as `[A-Za-z]+`. A narrower identifier
    // grammar guessed here is a fence that fails on a *correct* README the day a marked `$def`
    // contains a digit or an underscore: `` `OAuth2Mode` `` parses to nothing under `[A-Za-z]+`,
    // so the list would silently lose a member and the comparison would fail with no hint why.
    let censuses = 0;
    for (const match of prose.matchAll(
      /(\d+) `\$defs` carry the marker today \(([^)]*)\)/g,
    )) {
      censuses += 1;
      const quoted = [...match[2]!.matchAll(/`([^`]+)`/g)].map((name) => name[1] as string).sort();
      expect(quoted, `the marked \`$defs\` README.md names beside census ${censuses}`).toEqual(
        marked,
      );
    }
    if (censuses === 0) {
      wrong.push("README.md no longer lists the marked `$defs` by name beside their count");
    }

    expect(wrong).toEqual([]);
  });
});
