import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { ZodSchema, z } from "zod";
import * as protocol from "../src/index.js";
import { buildArtifact } from "./build.js";
import { compileArtifact, validatorFor } from "./testing.js";

/**
 * The consumers `expect.rejectedBy` may name — closed, and deliberately not including this
 * runner or the Go one.
 *
 * `rust-serde` is "deserialise the input into the type
 * `crates/cadre-protocol/src/generated.rs` declares for this `$def`", which is the only consumer
 * in the corpus that reads a document with something other than a JSON-Schema validator and can
 * therefore refuse one the artifact admits. Adding a member is a three-runner edit on purpose:
 * whoever adds it has to say which runner enforces it, and the two that cannot must still refuse
 * to load a vector naming a consumer they do not implement.
 */
const REJECTORS = ["rust-serde"] as const;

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
  /**
   * The input as an **ordered key/value list**, for the one input class `input` cannot carry: a
   * JSON object with the same key twice.
   *
   * Writing a duplicate key into `input` is impossible — this loader's own `JSON.parse` collapses
   * it before any runner sees it — so each runner serialises these pairs into JSON text itself,
   * in order, and parses that. The duplication is then a structural property of the corpus rather
   * than something that has to survive a parse, which is also what makes it checkable: at least
   * one key must repeat, or the vector would be an ordinary `input` in a costlier spelling.
   *
   * `input` stays required beside it and holds the **last-wins** object. Asserting that the text
   * this runner built parses to exactly that is where RFC 8259's unspecified duplicate-key
   * behaviour is pinned for JavaScript; the Go and Rust runners assert the same thing for theirs.
   */
  inputPairs: z.array(z.tuple([z.string().min(1), z.unknown()])).min(1).optional(),
  expect: z.strictObject({
    ok: z.boolean(),
    /**
     * Consumers that must **refuse** an input `ok` says zod and the artifact accept, mapped to a
     * substring their rejection message has to contain.
     *
     * The corpus's one per-language expectation, and it exists because two conforming readers of
     * the same artifact can still disagree about whether a document is admissible at all — a
     * duplicate key is last-wins to `JSON.parse` and a `duplicate field` error to serde's derive,
     * and 2^63 is an `integer` to every validator and out of range for the `i64` the generated
     * Rust renders. Before this key the corpus could only say "everyone accepts" or "everyone
     * rejects", so those cases could not be written down at all.
     *
     * The message substring is what keeps the assertion from passing for the wrong reason:
     * "rejected" is satisfied by a runner that failed to read the file, and naming
     * `duplicate field \`seq\`` is not. `ok` must be `true` alongside it — a rejection nobody
     * disagrees with is not a divergence, it is an ordinary `ok: false` vector — and the
     * vocabulary is closed, so a future entry naming a consumer *this* runner speaks for cannot
     * be waved through as someone else's problem.
     */
    rejectedBy: z.record(z.enum(REJECTORS), z.string().min(1)).optional(),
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
 * The JSON text an `inputPairs` vector describes: the pairs, in order, with no reordering and no
 * de-duplication.
 *
 * Each runner builds this itself rather than reading a pre-baked string out of the corpus, so a
 * corpus that claimed one thing and shipped another has nowhere to hide it. The three
 * serialisations differ in whitespace and are not compared; what is compared is the object each
 * one parses to.
 *
 * That comparison is **representation-blind here and representation-sensitive in the other two**:
 * JavaScript has one number type, while Go compares `json.Number` lexemes and Rust distinguishes
 * `Value::Number`'s integer and float arms. So a pair written `["seq", 7.0]` beside an `input` of
 * `{"seq": 7}` passes this runner and fails those — in the strict direction, but confusingly. Write
 * the winning pair's value with the same literal form as `input`.
 */
const textFromPairs = (pairs: readonly [string, unknown][]): string =>
  `{${pairs.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(",")}}`;

/**
 * The load-time rules that the zod shape above cannot state, checked against the *raw* JSON.
 *
 * `input` presence is one of them: `z.unknown()` accepts a missing key, so the shape alone would
 * let a vector with no input at all load and then assert a verdict about `undefined`. The Go and
 * Rust loaders both reject that, and this one has to agree or the three runners read different
 * corpora.
 */
const checkVector = (file: string, raw: Record<string, unknown>, vector: Vector): void => {
  const at = `${file}: vector ${vector.schema}/${vector.label}`;
  if (!Object.hasOwn(raw, "input")) throw new Error(`${at} has no input`);
  const pairs = vector.inputPairs;
  if (pairs !== undefined) {
    // A repeated key is not enough: `[["seq", 7], ["seq", 7]]` repeats and still cannot tell
    // first-wins from last-wins, so the corpus would claim to pin a divergence it no longer
    // observes. At least one key has to occur twice with *different* values. (Raised by an
    // independent review.)
    const byKey = new Map<string, Set<string>>();
    for (const [key, value] of pairs) {
      const values = byKey.get(key) ?? new Set<string>();
      values.add(show(value));
      byKey.set(key, values);
    }
    const shadowing = [...byKey.values()].some((values) => values.size > 1);
    if (!shadowing) {
      throw new Error(
        `${at} uses inputPairs and no key occurs twice with different values, so nothing here ` +
          `tells first-wins from last-wins`,
      );
    }
  }
  const rejectedBy = vector.expect.rejectedBy;
  if (rejectedBy !== undefined) {
    if (Object.keys(rejectedBy).length === 0) throw new Error(`${at} has an empty rejectedBy`);
    if (!vector.expect.ok) {
      throw new Error(
        `${at} is rejectedBy something and \`ok\` is false — a rejection every reader agrees on ` +
          `is an ordinary vector, not a divergence`,
      );
    }
  }
};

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
    const raw = JSON.parse(await readFile(new URL(file, dir), "utf8")) as {
      vectors?: Record<string, unknown>[];
    };
    const parsed = Corpus.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `${file} is not a valid corpus: ${parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}`,
      );
    }
    parsed.data.vectors.forEach((vector, index) => {
      checkVector(file, raw.vectors![index]!, { ...vector, file });
      out.push({ ...vector, file });
    });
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
      // The value zod is handed. For an `inputPairs` vector it is what *this engine's* parser
      // makes of the text, not the corpus's `input` — otherwise the duplicate key would never
      // reach `JSON.parse` and the last-wins claim would be asserted against itself.
      let subject = vector.input;
      if (vector.inputPairs !== undefined) {
        const text = textFromPairs(vector.inputPairs);
        let reparsed: unknown;
        try {
          reparsed = JSON.parse(text);
        } catch (error) {
          failures.push(`${at}: inputPairs does not serialise to JSON: ${String(error)}`);
          continue;
        }
        if (show(reparsed) !== show(vector.input)) {
          failures.push(
            `${at}: JSON.parse of the inputPairs text is ${show(reparsed)}, ` +
              `and \`input\` says ${show(vector.input)}`,
          );
          continue;
        }
        subject = reparsed;
      }
      const result = schema.safeParse(subject);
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
      "base64.json": 7,
      "duplicate-keys.json": 2,
      "nullability.json": 7,
      "numbers.json": 5,
      "open-enum.json": 10,
      "path-style.json": 9,
      "refinements.json": 24,
      "session-state.json": 15,
      "unions.json": 10,
    });
    expect(new Set(vectors.map((v) => `${v.schema}/${v.label}`)).size).toBe(vectors.length);
  });

  /**
   * The coverage ratio README.md quotes, asserted rather than written down.
   *
   * "The corpus reaches N of the artifact's M `$defs`" is the sentence #145 was filed about, and
   * it had been wrong twice by the time it was: the schema grows on its own, so a number in prose
   * decays without anyone touching the corpus. Both halves are computed here — M from the
   * artifact, the named set from the files — so the claim cannot drift from the thing it
   * describes, and adding a vector for a new `$def` is an edit to *this* list rather than to a
   * paragraph nobody re-measures.
   *
   * The named set is what the corpus **decides verdicts for**. Definitions those 20 reach through
   * `$ref` — `FsEntry`, `FsError`, `AgentPtyTarget`, `SessionId`, and so on — are exercised
   * incidentally and are deliberately not counted: an empty `entries: []` array reaches `FsEntry`
   * and proves nothing about it, so folding them in would inflate the number in exactly the
   * direction #145 says not to.
   */
  it("says how much of the artifact it reaches", async () => {
    const vectors = await collectVectors(DIR);
    const named = [...new Set(vectors.map((v) => v.schema))].sort();
    expect(named).toEqual([
      "BinaryFrameHeader",
      "ClientCommand",
      "DaemonEvent",
      "DaemonInfoResult",
      "DeviceAuthPollResponse",
      "FsError",
      "FsListDirResult",
      "MachineInfo",
      "PlanEntry",
      "PluginScope",
      "PtyInput",
      "PtyOutput",
      "PtyTarget",
      "RelayFrame",
      "SessionErrorData",
      "SessionOccupant",
      "SessionSummary",
      "ToolCallData",
      "UplinkHello",
      "WorkspaceArchiveSettingsRequest",
    ]);
    const defs = Object.keys((await buildArtifact("permissive")).$defs);
    expect(defs.length).toBe(581);
    // Every named schema has to be a `$def`, or the ratio is being computed against a
    // denominator the numerator is not drawn from.
    expect(named.filter((name) => !defs.includes(name))).toEqual([]);

    // And which file each schema is exercised from, because the per-file counts alone do not bind
    // a vector to its mechanism: `base64.json` and `nullability.json` hold seven vectors each, so
    // swapping one between them left every count, every label set and the list above unchanged.
    // README.md's table says the file name *is* the mechanism; this is what holds it to that.
    // (Raised by an independent review.)
    const perFile = new Map<string, Set<string>>();
    for (const v of vectors) perFile.set(v.file, (perFile.get(v.file) ?? new Set()).add(v.schema));
    expect(
      Object.fromEntries([...perFile].map(([file, set]) => [file, [...set].sort()])),
    ).toEqual({
      "base64.json": ["PtyInput"],
      "duplicate-keys.json": ["PtyOutput", "PtyTarget"],
      "nullability.json": ["FsListDirResult"],
      "numbers.json": ["PtyOutput"],
      "open-enum.json": ["FsError", "PlanEntry", "SessionErrorData", "ToolCallData"],
      "path-style.json": ["DaemonInfoResult", "MachineInfo", "UplinkHello"],
      "refinements.json": [
        "BinaryFrameHeader",
        "PluginScope",
        "RelayFrame",
        "SessionOccupant",
        "WorkspaceArchiveSettingsRequest",
      ],
      "session-state.json": ["SessionSummary"],
      "unions.json": ["ClientCommand", "DaemonEvent", "DeviceAuthPollResponse", "PtyTarget"],
    });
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

  /**
   * The `rejectedBy` half of the corpus, from the side that does the accepting.
   *
   * This runner cannot execute the Rust deserialiser, so what it owns is the other half of the
   * asymmetry: zod **and** the artifact admit every one of these inputs, which is what makes
   * "serde refuses it" a divergence rather than a shared verdict. Pinned by label for the reason
   * the two runners pin their own splits — a floor of "at least one" leaves the rest free to stop
   * measuring anything, and a deleted case would take the only record of the divergence with it.
   */
  it("accepts the inputs it says another language refuses", async () => {
    const diverging = (await collectVectors(DIR)).filter(
      (v) => v.expect.rejectedBy !== undefined,
    );
    expect(diverging.map((v) => `${v.schema}/${v.label}`).sort()).toEqual([
      "PtyOutput/2^63 satisfies every validator and does not fit the i64 the Rust type renders",
      "PtyOutput/a repeated key is last-wins to zod and to a validator, and a refusal to serde",
    ]);
    const ajv = compileArtifact(await buildArtifact("permissive"));
    for (const v of diverging) {
      const subject =
        v.inputPairs === undefined ? v.input : JSON.parse(textFromPairs(v.inputPairs));
      expect(schemaByName(v.schema)?.safeParse(subject).success, `zod: ${v.label}`).toBe(true);
      expect(validatorFor(ajv, v.schema)(subject), `artifact: ${v.label}`).toBe(true);
      // Every named consumer must be one the corpus format knows, and must say what its refusal
      // has to look like — "it errors somehow" is what lets a rejection pass for the wrong reason.
      for (const [who, because] of Object.entries(v.expect.rejectedBy!)) {
        expect(REJECTORS as readonly string[]).toContain(who);
        expect(because.length, `${who}: ${v.label}`).toBeGreaterThan(0);
      }
    }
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

  /**
   * The load-time rules the new keys need, exercised rather than described.
   *
   * Each of these three is a way to write a vector that *looks* like it constrains something and
   * does not: a `rejectedBy` beside `ok: false` asserts a rejection everyone already agrees on,
   * `inputPairs` with no repeated key is a costly spelling of `input`, and an `inputPairs` text
   * that does not parse to `input` means the corpus's own two halves disagree. The last is caught
   * by the runner rather than the loader, because it is a claim about *this* engine's parser.
   */
  it("refuses a vector whose expectation cannot fail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadre-vectors-"));
    const url = new URL(`${pathToFileURL(dir).href}/`);
    const write = async (body: unknown) =>
      writeFile(new URL("probe.json", url), JSON.stringify(body), "utf8");
    try {
      const ok = { schema: "PtyInput", label: "l", input: {}, expect: { ok: false } };
      await write({ vectors: [ok] });
      await expect(collectVectors(url)).resolves.toHaveLength(1);

      await write({ vectors: [{ ...ok, expect: { ok: false, rejectedBy: { "rust-serde": "x" } } }] });
      await expect(collectVectors(url)).rejects.toThrow(/rejectedBy something and `ok` is false/);

      await write({ vectors: [{ ...ok, inputPairs: [["a", 1], ["b", 2]] }] });
      await expect(collectVectors(url)).rejects.toThrow(/no key occurs twice/);

      // The subtler half of the same rule: a key that repeats with the *same* value cannot tell
      // first-wins from last-wins either, and reads exactly like a vector that can.
      await write({ vectors: [{ ...ok, inputPairs: [["a", 1], ["a", 1]] }] });
      await expect(collectVectors(url)).rejects.toThrow(/no key occurs twice/);

      await write({ vectors: [{ ...ok, inputPairs: [["a", 1], ["a", 2]] }] });
      await expect(collectVectors(url)).resolves.toHaveLength(1);

      await write({ vectors: [{ ...ok, inputPairs: [["", 1], ["", 2]] }] });
      await expect(collectVectors(url)).rejects.toThrow(/not a valid corpus/);

      const { input: _drop, ...noInput } = ok;
      await write({ vectors: [noInput] });
      await expect(collectVectors(url)).rejects.toThrow(/has no input/);

      await write({ vectors: [{ ...ok, expect: { ok: true, rejectedBy: { serde: "x" } } }] });
      await expect(collectVectors(url)).rejects.toThrow(/not a valid corpus/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
