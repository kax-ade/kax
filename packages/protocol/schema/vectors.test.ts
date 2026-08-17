import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { ZodSchema, z } from "zod";
import * as protocol from "../src/index.js";
import { buildArtifact } from "./build.js";
import { compileArtifact, validatorFor } from "./testing.js";

/**
 * The corpus file format, validated at load time.
 *
 * Strict on purpose. Every assertion this runner makes is opt-in through a key name, so a
 * corpus read with a bare cast degrades silently: `output` mistyped as `outputs`, or set to
 * `null`, leaves `?? {}` to assert nothing at all and the vector still reports green while
 * checking only the verdict. For a corpus whose whole job is to constrain a second-language
 * implementation, a typo that removes a constraint has to be a load error.
 */
const Vector = z.strictObject({
  schema: z.string().min(1),
  label: z.string().min(1),
  input: z.unknown(),
  expect: z.strictObject({
    ok: z.boolean(),
    /** Keys whose *parsed* value is asserted — defaults applied, transforms run. */
    output: z.record(z.unknown()).optional(),
    /** Keys the parse must have *removed* from the output — zod's strip. */
    absent: z.array(z.string().min(1)).optional(),
    /**
     * Keys a fallback answered "the peer did not say" for.
     *
     * A different claim from {@link absent}, and kept separate because zod's two ways of saying
     * "not here" are not the same object: `.strip()` *deletes* the key (`class`), while
     * `.catch(undefined)` leaves it **present with the value `undefined`** (`pathStyle`) —
     * measured, and `Object.hasOwn` tells them apart. Folding the two would have let a strip
     * regression that merely blanked a key pass the `absent` assertion.
     *
     * What the two share is the wire: both serialise away, and Rust's `None` plus
     * `skip_serializing_if` produces the same bytes. So this is checked as "carried by the
     * input, `undefined` in the parse output, and gone from the value that would be sent".
     */
    degraded: z.array(z.string().min(1)).optional(),
  }),
});
const Corpus = z.strictObject({ note: z.string().optional(), vectors: z.array(Vector).min(1) });

type Vector = z.infer<typeof Vector> & { file: string };

const DIR = new URL("./vectors/", import.meta.url);

/**
 * Every vector in every `*.json` under `dir`, tagged with the file it came from.
 *
 * Throws on an empty corpus rather than reporting a vacuous pass: this runner's whole job
 * is to keep a second-language implementation honest, and one that quietly finds no files
 * reports green forever. The Go runner in the next task reads the same directory.
 */
export const collectVectors = async (dir: URL): Promise<Vector[]> => {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  const out: Vector[] = [];
  for (const file of files) {
    const parsed = Corpus.safeParse(JSON.parse(await readFile(new URL(file, dir), "utf8")));
    if (!parsed.success) {
      throw new Error(
        `${file} is not a valid corpus: ${parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}`,
      );
    }
    for (const vector of parsed.data.vectors) out.push({ ...vector, file });
  }
  if (out.length === 0) throw new Error(`no vectors found under ${dir.href}`);
  return out;
};

const schemaByName = (name: string): ZodSchema | undefined => {
  const value = (protocol as unknown as Record<string, unknown>)[name];
  return value instanceof ZodSchema ? value : undefined;
};

/**
 * Order-insensitive JSON, so a nested expected value is compared by content. Plain
 * `JSON.stringify` would make `{a,b}` and `{b,a}` unequal, which every expectation in the
 * corpus today avoids only by being scalar. `undefined` is kept distinct from `null`
 * because "the key is missing" and "the key is null" are different verdicts here.
 */
const show = (value: unknown): string =>
  value === undefined
    ? "undefined"
    : JSON.stringify(value, (_key, node: unknown) =>
        node !== null && typeof node === "object" && !Array.isArray(node)
          ? Object.fromEntries(
              Object.entries(node as Record<string, unknown>).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              ),
            )
          : node,
      );

describe("conformance vectors", () => {
  it("agree with zod", async () => {
    const vectors = await collectVectors(DIR);
    const failures: string[] = [];
    for (const vector of vectors) {
      const at = `${vector.file} :: ${vector.schema}/${vector.label}`;
      const schema = schemaByName(vector.schema);
      if (schema === undefined) {
        failures.push(`${at}: no exported zod schema named ${vector.schema}`);
        continue;
      }
      const result = schema.safeParse(vector.input);
      if (result.success !== vector.expect.ok) {
        const why = result.success
          ? ""
          : `: ${result.error.issues.map((i) => i.message).join("; ")}`;
        failures.push(`${at}: want ok=${vector.expect.ok} got ok=${result.success}${why}`);
        continue;
      }
      if (!result.success) continue;
      const wants = vector.expect.output ?? {};
      const absent = vector.expect.absent ?? [];
      const degraded = vector.expect.degraded ?? [];
      if (
        (Object.keys(wants).length > 0 || absent.length > 0 || degraded.length > 0) &&
        (typeof result.data !== "object" || result.data === null)
      ) {
        failures.push(`${at}: output assertions need an object, parsed ${show(result.data)}`);
        continue;
      }
      const parsed = result.data as Record<string, unknown>;
      for (const [key, want] of Object.entries(wants)) {
        if (show(parsed[key]) !== show(want)) {
          failures.push(`${at}: output.${key} want ${show(want)} got ${show(parsed[key])}`);
        }
      }
      for (const key of absent) {
        // hasOwn, not `in`: `in` walks the prototype chain, so an absent `constructor` or
        // `toString` would be reported present.
        if (Object.hasOwn(parsed, key)) {
          failures.push(`${at}: ${key} should be absent, got ${show(parsed[key])}`);
        }
      }
      // What the parse would actually send. `JSON.stringify` drops an `undefined`-valued key,
      // which is how zod spells the `.catch()` fallback, and keeps everything else.
      const onTheWire = JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>;
      for (const key of degraded) {
        // The input must have carried it, or "the fallback answered" asserts nothing: a renamed
        // key in the vector's input would leave this green while the degrade stopped happening.
        if (!Object.hasOwn(vector.input as Record<string, unknown>, key)) {
          failures.push(`${at}: expect.degraded names ${key}, which the input never carried`);
        }
        if (parsed[key] !== undefined) {
          failures.push(`${at}: ${key} should have degraded, got ${show(parsed[key])}`);
        }
        if (Object.hasOwn(onTheWire, key)) {
          failures.push(`${at}: a degraded ${key} must not reach the wire`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  /**
   * Pinned counts, not `> 0`. Both other tests are satisfied by a single surviving vector
   * per file, so without this a deletion — or a duplicate label replacing a distinct case —
   * silently narrows the contract a second implementation is held to. Update the numbers
   * when adding vectors; that edit is the point.
   */
  it("executes the whole corpus", async () => {
    const vectors = await collectVectors(DIR);
    const perFile = new Map<string, number>();
    for (const v of vectors) perFile.set(v.file, (perFile.get(v.file) ?? 0) + 1);
    expect(Object.fromEntries(perFile)).toEqual({
      "open-enum.json": 10,
      "path-style.json": 9,
      "refinements.json": 20,
      "session-state.json": 15,
    });
    expect(new Set(vectors.map((v) => `${v.schema}/${v.label}`)).size).toBe(vectors.length);
  });

  /**
   * Substantiates session-state.json's `note`, which is a claim a second-language
   * implementer will act on. Measured, not assumed: the codegen artifact *rejects* every
   * legacy input, while the permissive artifact *accepts* it and derives nothing — so
   * "validate, then read the field" is impossible under one artifact and green-but-wrong
   * under the other. If a future change makes either artifact agree with zod here, this
   * corpus has lost its reason to exist and the note is stale.
   */
  it("neither artifact can stand in for the legacy migration", async () => {
    // Only inputs zod *accepts*: the claim is about valid legacy traffic. The corpus also
    // holds a `class`-carrying vector that is genuinely invalid (missing sessionId), which
    // every validator rightly rejects.
    const legacy = (await collectVectors(DIR)).filter(
      (v) =>
        v.file === "session-state.json" &&
        v.expect.ok &&
        (v.input as Record<string, unknown>)["class"] !== undefined,
    );
    expect(legacy.length).toBeGreaterThan(0);
    const verdict = async (variant: "permissive" | "codegen") => {
      const ajv = compileArtifact(await buildArtifact(variant));
      return legacy.map((v) => validatorFor(ajv, v.schema)(v.input) === true);
    };
    expect(await verdict("permissive")).toEqual(legacy.map(() => true));
    expect(await verdict("codegen")).toEqual(legacy.map(() => false));

    // And the harm behind the permissive `true`: the input it waved through carries no
    // usable `state` of its own, while zod's output does. Accepting is not deriving.
    for (const v of legacy) {
      const input = v.input as Record<string, unknown>;
      const derived = (v.expect.output ?? {})["state"];
      if (input["state"] === undefined) expect(derived, v.label).toBeDefined();
      expect(Object.hasOwn(input, "class"), v.label).toBe(true);
    }
  });

  /**
   * Substantiates path-style.json's `note`, which is the claim #108 turns on: neither artifact
   * can stand in for `.catch()` either, and a peer generated from one alone rejects a message
   * this package absorbs.
   *
   * Measured rather than asserted from the source, because the whole point is that the source's
   * `.catch()` leaves no trace in the artifact — `PathStyleField` emits as
   * `{"anyOf":[{"not":{}},{"$ref":"#/$defs/PathStyle"}]}`, byte-identical to a bare
   * `.optional()`. If a future emitter ever *does* carry the fallback, both artifacts start
   * agreeing with zod here, this corpus's reason to exist is gone, and this test says so.
   */
  it("neither artifact can stand in for the .catch() fallback", async () => {
    const degrading = (await collectVectors(DIR)).filter(
      (v) => v.expect.ok && (v.expect.degraded ?? []).length > 0,
    );
    expect(degrading.length).toBeGreaterThan(0);
    const verdict = async (variant: "permissive" | "codegen") => {
      const ajv = compileArtifact(await buildArtifact(variant));
      return degrading.map((v) => validatorFor(ajv, v.schema)(v.input) === true);
    };
    // Both reject, where zod accepted every one of them: the divergence, in the direction that
    // costs a peer the whole message.
    expect(await verdict("permissive")).toEqual(degrading.map(() => false));
    expect(await verdict("codegen")).toEqual(degrading.map(() => false));
  });

  it("refuses an empty corpus directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadre-vectors-"));
    try {
      await expect(collectVectors(new URL(`${pathToFileURL(dir).href}/`))).rejects.toThrow(
        /no vectors found/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
