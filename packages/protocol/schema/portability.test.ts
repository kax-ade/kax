import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as protocol from "../src/index.js";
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

/**
 * Sites where an unportable construct is deliberate, keyed by the *exact* source line rather than
 * by file or construct: a second `.catch(` anywhere — including elsewhere in `paths.ts` — still
 * trips the guard, the same reason `fence.test.ts` keys its exemptions by schema name too.
 *
 * `PathStyleField` degrades an unrecognised path style to `undefined` so that a newer daemon
 * naming a style this build has never heard of cannot fail the whole message and take a machine's
 * row with it (the additive rule, decisions §8). JSON Schema has no fallback keyword, so the
 * artifact describes the strict two-value enum instead — meaning a Go or Rust peer generated from
 * it *rejects* exactly the value the TypeScript peer degrades.
 *
 * The artifact still cannot say this — #108 settled it the other way, by making the *generated
 * peers* degrade instead of teaching the artifact a fallback it has no keyword for. Both Rust
 * (`crates/cadre-protocol/src/codegen.rs`, `OPEN_ENUMS`, and `serde_support::optional_degrading`)
 * and Go (`packages/protocol/go/codegen.go`, `DegradingEnumDefs`, and `degrading.go`, #161) port
 * the degrade in generated types and run all 9 `vectors/path-style.json` cases. "Openness lives
 * in the zod source alone" is fenced for both languages by the cross-language tests below rather
 * than left to a doc comment.
 *
 * The first entry is the doc comment that explains the second; the guard matches source text and
 * does not know a comment from code.
 */
const EXEMPT = new Set([
  "paths.ts:* `.catch(undefined)` rather than a bare `.optional()`: an enum is a closed set on the wire, so a",
  "paths.ts:export const PathStyleField = PathStyle.optional().catch(undefined);",
]);

describe("portability guards", () => {
  it("the source uses no construct the artifact cannot express", async () => {
    const hits: string[] = [];
    for (const { file, text } of await sources()) {
      text.split(/\r?\n/).forEach((line, index) => {
        if (EXEMPT.has(`${file}:${line.trim()}`)) return;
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

  /**
   * Every emitted `pattern` compiles in an engine without lookaround or backreferences.
   *
   * JavaScript's regex engine backtracks and therefore has constructs RE2 and Rust's `regex` crate
   * deliberately do not. Both of the artifact's non-TypeScript consumers are one of those:
   * `services/api/internal/registry` compiles the whole schema with `santhosh-tekuri/jsonschema`
   * over Go's RE2, and `crates/cadre-protocol` reads it through Rust. **One uncompilable pattern
   * fails the entire artifact**, not just its own `$def` — so a lookahead added to a string schema
   * nobody has heard of takes manifest validation down with it.
   *
   * That is not hypothetical. `PluginRegistryPath` was first written `^\/(?![/\\])[!-~]*$`, which
   * passed every *vitest* file in this package — the flags guard above reads flags, and
   * `compile.test.ts` runs `ajv`, which is JavaScript — and made every publish in the registry
   * answer `422` with "not valid against metaschema".
   *
   * **This is a fast duplicate of a check that already exists, not the only one.**
   * `go/conformance_test.go` compiles the artifact with the same library the registry uses and does
   * go red on a lookahead (verified by reintroducing one: 485 `$defs` failed to compile and 0 of 85
   * vectors ran). It runs after vitest in `pnpm --filter @cadre/protocol test` and needs a Go
   * toolchain; this runs in 50ms with neither, and names the construct instead of reporting that the
   * whole artifact stopped compiling. Keeping both is the point — the authority stays with the real
   * compiler, and the diagnosis arrives from here.
   *
   * Read from the built artifact rather than from source text, so a pattern nested inside an
   * object's shape — where a line-oriented grep sees nothing — is covered too. It is still lexical:
   * a construct outside the list below passes here and fails there, which is the division of labour
   * above rather than a hole in it.
   */
  it("every emitted pattern compiles without lookaround or backreferences", async () => {
    const HOSTILE = [
      { needle: "(?=", why: "lookahead: RE2 and Rust's regex crate have none" },
      { needle: "(?!", why: "negative lookahead: RE2 and Rust's regex crate have none" },
      { needle: "(?<=", why: "lookbehind: RE2 and Rust's regex crate have none" },
      { needle: "(?<!", why: "negative lookbehind: RE2 and Rust's regex crate have none" },
      { needle: "(?>", why: "atomic group: not in RE2" },
      { needle: "\\k<", why: "named backreference: not in RE2" },
    ] as const;

    const artifact = await buildArtifact("permissive");
    const hits: string[] = [];
    const walk = (node: unknown, where: string) => {
      if (Array.isArray(node)) {
        node.forEach((child, index) => walk(child, `${where}/${index}`));
        return;
      }
      if (node === null || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key === "pattern" && typeof value === "string") {
          for (const { needle, why } of HOSTILE) {
            if (value.includes(needle)) hits.push(`${where}: ${value} uses ${needle} — ${why}`);
          }
          // A numeric backreference, which `\1` spells and `\\1` (an escaped literal backslash
          // followed by a digit) does not. Counting the backslashes is what tells them apart.
          for (const match of value.matchAll(/(\\+)([1-9])/g)) {
            if (match[1]!.length % 2 === 1) {
              hits.push(`${where}: ${value} uses \\${match[2]} — backreference: not in RE2`);
            }
          }
        }
        walk(value, `${where}/${key}`);
      }
    };
    walk(artifact, "#");
    expect(hits).toEqual([]);
  });

  /**
   * The `.catch()` sites and the Rust generator's `OPEN_ENUMS` name the same schemas — #108.
   *
   * This is the fence the artifact cannot be. `.catch()` leaves no trace in either committed
   * artifact (`PathStyleField` emits exactly what a bare `.optional()` would), so the Rust
   * generator carries a hand-written list of which `$defs` a peer may extend, and a
   * hand-written list beside a `.catch()` in another language is a drift waiting to happen.
   * Comparing the two from here is the only place they meet at all.
   *
   * Enumerated from the *barrel at runtime* rather than from source text, because that is what
   * makes it an enumeration rather than a grep: `instanceof z.ZodCatch` is the schema saying so.
   * The textual guard above is what extends this to nested sites — it fails on any `.catch(`
   * that is not the one exempted line, so a `.catch()` buried inside an object's shape (which
   * this scan would miss) cannot land unnoticed either. The two together are the claim.
   *
   * Read from `generated.rs`, not from the generator's own source: `codegen.rs`'s `OPEN_ENUMS`
   * is Rust the compiler reads and this is a regex, so a *commented-out* entry would count here
   * and not there, and the fence would go green on a list Rust never built. `generated.rs` is
   * byte-compared against a fresh generator run (`tests/generated_fresh.rs`), so what this reads
   * is what the generator emitted.
   */
  it("the Rust generator opens exactly the schemas zod catches", async () => {
    const caught = Object.entries(protocol as Record<string, unknown>)
      .filter(([, value]) => value instanceof z.ZodCatch)
      .map(([name]) => name)
      .sort();
    // Not a `> 0` floor: the list is the assertion, and an empty one would make the comparison
    // below pass vacuously against an empty Rust list.
    expect(caught).toEqual(["PathStyleField"]);

    const rust = await readFile(
      new URL("../../../crates/cadre-protocol/src/generated.rs", import.meta.url),
      "utf8",
    );
    const list = /\npub const OPEN_ENUM_DEFS: &\[&str\] = &\[(.*)\];\n/.exec(rust);
    expect(list, "OPEN_ENUM_DEFS is not where this test expects it in generated.rs").not.toBeNull();
    const open = [...(list?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!).sort();
    expect(open).toEqual(caught);
  });

  it("the Go generator opens exactly the schemas zod catches", async () => {
    const caught = Object.entries(protocol as Record<string, unknown>)
      .filter(([, value]) => value instanceof z.ZodCatch)
      .map(([name]) => name)
      .sort();
    expect(caught).toEqual(["PathStyleField"]);

    const go = await readFile(new URL("../go/generated.go", import.meta.url), "utf8");
    const list = /\nvar DegradingEnumDefs = \[\]string\{(.*)\}\n/.exec(go);
    expect(list, "DegradingEnumDefs is not where this test expects it in go/generated.go").not.toBeNull();
    const open = [...(list?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!).sort();
    expect(open).toEqual(caught);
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
