import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { buildArtifact } from "./build.js";

const sources = async (): Promise<{ file: string; text: string }[]> => {
  const dir = new URL("../src/", import.meta.url);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  return Promise.all(
    files.map(async (file) => ({ file, text: await readFile(new URL(file, dir), "utf8") })),
  );
};

/**
 * zod constructs whose semantics no JSON Schema keyword can carry, listed with what breaks.
 *
 * All of these are currently absent from the package, which is *why* the artifact is
 * trustworthy — the emitter's output happens to describe every schema faithfully. That is a
 * property of today's source, not of the emitter, and nothing else in the suite would notice
 * one being introduced: `.transform()` would silently produce an artifact describing the
 * pre-transform shape, and the differential fuzz only covers four named schemas.
 *
 * A hit here is not necessarily a mistake. It means the construct needs either a conformance
 * vector, an entry in the refinement rules, or a documented gap — the same treatment
 * `z.preprocess` already gets — before it can be trusted to travel.
 */
const UNPORTABLE = [
  { needle: ".transform(", why: "output differs from input; the artifact would describe the pre-transform shape" },
  { needle: ".pipe(", why: "same as .transform(): the artifact sees only one end of the pipe" },
  { needle: ".catch(", why: "turns a rejection into a value; JSON Schema has no fallback keyword" },
  { needle: "z.coerce.", why: "coercion accepts inputs the emitted `type` rejects, e.g. \"1\" for a number" },
  { needle: "z.custom", why: "an opaque predicate, exactly what the emitter cannot see into" },
  { needle: "z.intersection", why: "closed-object intersections contradict themselves in the codegen artifact" },
  { needle: "z.tuple", why: "draft-7 items/additionalItems vs 2020-12 prefixItems: the relabelling would change meaning" },
  { needle: "z.lazy", why: "recursive schemas are the emitter's worst case and are untested here" },
  { needle: "z.date", why: "a Date is not JSON; the wire contract is RFC 3339 strings" },
  { needle: ".brand", why: "branding is a TypeScript-only type-level marker" },
] as const;

describe("portability guards", () => {
  it("the source uses no construct the artifact cannot express", async () => {
    const hits: string[] = [];
    for (const { file, text } of await sources()) {
      text.split(/\r?\n/).forEach((line, index) => {
        for (const { needle, why } of UNPORTABLE) {
          if (line.includes(needle)) hits.push(`${file}:${index + 1} uses ${needle} — ${why}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });

  it("every schema regex is flag-free, so the pattern text is the whole rule", async () => {
    // JSON Schema carries only the pattern, never the flags. A `u`, `i`, `m` or `s` flag on a
    // zod regex is therefore lost in emission and the two engines diverge silently: `/^.$/`
    // without `u` rejects an astral code point in JavaScript, while a Unicode-aware validator
    // accepts it. Restrict schema regexes to the flagless subset rather than trying to encode
    // flags into the pattern.
    const flagged: string[] = [];
    for (const { file, text } of await sources()) {
      text.split(/\r?\n/).forEach((line, index) => {
        // A regex literal carrying at least one flag: /.../gimsuy
        for (const match of line.matchAll(/=\s*\/(?:[^/\\\n]|\\.)+\/([gimsuyd]+)/g)) {
          flagged.push(`${file}:${index + 1} regex has flags "${match[1]}"`);
        }
      });
    }
    expect(flagged).toEqual([]);
  });

  it("no property name needs JSON Pointer escaping", async () => {
    // Synthetic `Shared_*` names are derived from a pointer's last segment, and references to
    // them are plain `#/$defs/<name>`. A property containing "/" or "~" would need RFC 6901
    // escaping ("~1", "~0") to be addressable, and sanitising instead would let two distinct
    // names collide and reintroduce order-dependent suffixing.
    const artifact = await buildArtifact("permissive");
    const offenders = new Set<string>();
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (node === null || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      const properties = record["properties"];
      if (properties !== null && typeof properties === "object") {
        for (const key of Object.keys(properties)) {
          if (key.includes("/") || key.includes("~")) offenders.add(key);
        }
      }
      Object.values(record).forEach(walk);
    };
    walk(artifact.$defs);
    expect([...offenders]).toEqual([]);
  });
});
