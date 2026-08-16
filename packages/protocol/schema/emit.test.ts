import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { buildArtifact } from "./build.js";
import { collectSchemas, emit } from "./emit.js";

describe("schema emission", () => {
  it("finds every exported zod schema in the barrel", async () => {
    const schemas = await collectSchemas();
    expect(Object.keys(schemas).length).toBe(273);
  });

  it("converts all of them without throwing", async () => {
    const schemas = await collectSchemas();
    const { artifact, failures } = emit(schemas, { variant: "permissive" });
    expect(failures).toEqual([]);
    expect(Object.keys(artifact.$defs)).toHaveLength(273);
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
   */
  it("README quotes the censuses it actually measures", async () => {
    const exported = Object.keys(await collectSchemas()).length;
    const defs = Object.keys((await buildArtifact("permissive")).$defs).length;

    // Line wraps put a newline between the number and its noun in three places.
    const prose = (
      await readFile(new URL("./README.md", import.meta.url), "utf8")
    ).replace(/\s+/g, " ");

    const wrong: string[] = [];
    const check = (pattern: RegExp, want: number) => {
      for (const match of prose.matchAll(pattern)) {
        const got = Number(match[1]);
        if (got !== want) wrong.push(`"${match[0].trim()}" should say ${want}`);
      }
    };
    // The pre-hoist census is the export count, not the artifact's, so it is excluded from
    // the `$defs` rule and fenced separately rather than left out.
    check(/(\d+) (?:`\$defs`(?! emitted pre-hoist)|definitions)/g, defs);
    check(/artifact has (\d+)/g, defs);
    check(/(\d+) `\$defs` emitted pre-hoist/g, exported);
    check(/(\d+) (?:exported zod schemas|zod parsers)/g, exported);
    check(/across all (\d+) schemas/g, exported);

    expect(wrong).toEqual([]);
  });
});
