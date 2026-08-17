import { describe, expect, it } from "vitest";
import type { ZodTypeAny } from "zod";
import * as protocol from "../src/index.js";
import { buildArtifact } from "./build.js";
import { compileArtifact, validatorFor } from "./testing.js";

/**
 * The boundary cases README.md's gap 3 states as **measured**, executed.
 *
 * Everything else in this directory fences the artifact against the source. This file fences
 * the *documentation* against both, and it exists because gap 3 is the one section of that
 * document written entirely in the past tense: "Measured: `startedAt: "hello"` passes the
 * artifact and fails zod", "zod rejects it and the artifact accepts it". Nothing re-ran any
 * of it. §3 of the migration tracker (#91) records the consequence in its own words — "no
 * boundary vectors for format, datetime grammar, or string length" — so a divergence that
 * closed, widened, or reversed would be discovered by a reader disbelieving the README rather
 * than by a test.
 *
 * These are deliberately **not** conformance vectors. A vector carries one verdict that every
 * runner must reproduce, and the whole content of a case here is that the two engines
 * *disagree*; expressing it as a vector would mean adding a third skip class to the Go runner
 * to describe something no validator can be expected to decide. The corpus stays the set of
 * cases where agreement is required, and disagreement is measured here.
 *
 * All but the last case below are the artifact accepting what zod rejects — the forward-compatible
 * direction, harmless to the one-directional invariant (see "The direction of the residual
 * gap"). If one ever inverts, this test fails and the invariant has a second counterexample
 * beside gap 7.
 *
 * The last one is a different animal and is here for the same reason the others are: it is a
 * disagreement, so it cannot be a vector. Both engines *accept* an integer above 2^53 and this
 * engine has silently changed its value by the time they do, so what diverges is not the verdict
 * but the number the two peers now hold. See gap 8.
 */

const artifact = await buildArtifact("permissive");
const ajv = compileArtifact(artifact);

const zodAccepts = (name: string, input: unknown) =>
  ((protocol as unknown as Record<string, ZodTypeAny>)[name] as ZodTypeAny).safeParse(input)
    .success;
const artifactAccepts = (name: string, input: unknown) => validatorFor(ajv, name)(input) === true;

/** zod rejects, the artifact accepts — asserted as one verdict pair so a flip names itself. */
const diverges = (name: string, input: unknown) => ({
  zod: zodAccepts(name, input),
  artifact: artifactAccepts(name, input),
});
const DIVERGES = { zod: false, artifact: true };
const AGREES = { zod: true, artifact: true };

describe("measured artifact/zod divergences", () => {
  /**
   * Draft 2020-12 makes `format` an annotation, and `testing.ts` declares the three the
   * emitter names as an allowlist rather than installing `ajv-formats` — so no assertion
   * happens on either side of the Go/TypeScript seam. All 5 sites are covered: `Timestamp`
   * (every timestamp on the wire), the two `uri`s and the two `email`s.
   */
  it("does not assert any of the three formats the artifact names", () => {
    expect(diverges("Timestamp", "hello")).toEqual(DIVERGES);
    expect(diverges("LoginRequest", { email: "hello", password: "x" })).toEqual(DIVERGES);
    expect(
      diverges("RegisterRequest", { email: "hello", password: "12345678", displayName: "x" }),
    ).toEqual(DIVERGES);
    expect(
      diverges("ChunkRegisterResponse", {
        index: 0,
        objectKey: "k",
        keyId: 0,
        putUrl: "hello",
        ttlSeconds: 1,
      }),
    ).toEqual(DIVERGES);
    expect(
      diverges("ArchiveChunkEntry", {
        index: 0,
        keyId: 0,
        nonce: "n",
        size: 1,
        getUrl: "hello",
      }),
    ).toEqual(DIVERGES);
  });

  /**
   * The half of gap 3 that survives turning assertion on: `Timestamp` is
   * `z.string().datetime({ offset: true })`, a specific grammar rather than "RFC 3339-ish".
   * A `date-time` checker would close the "hello" case above and say nothing about these two,
   * which is the argument for not enabling assertion in one runner only.
   */
  it("carries a datetime grammar no date-time checker reproduces", () => {
    expect(diverges("Timestamp", "2026-01-01T00:00:00Z")).toEqual(AGREES);
    expect(diverges("Timestamp", "2026-01-01T00:00:00+01:00")).toEqual(AGREES);
    expect(diverges("Timestamp", "2026-01-01 00:00:00Z")).toEqual(DIVERGES);
    expect(diverges("Timestamp", "2026-01-01T00:00:00")).toEqual(DIVERGES);
  });

  /**
   * JavaScript measures `String.prototype.length` in UTF-16 code units; JSON Schema measures
   * code points. `TerminalId` is `z.string().min(1).max(128)`, so 100 astral characters are
   * 200 units and 100 points.
   *
   * The bound is read out of the artifact rather than written down, and the two counts are
   * asserted to straddle it. Otherwise the case stops being a boundary case the moment
   * `TerminalId`'s bound moves: at `max(150)` a 100-astral string still diverges, so the
   * verdicts alone would stay green while the boundary this documents had shifted.
   */
  it("counts a string's length in two different units", () => {
    const bound = (artifact.$defs["TerminalId"] as { maxLength?: number }).maxLength;
    expect(bound).toBe(128);

    const astral = "\u{1F600}".repeat(100);
    expect(astral.length).toBe(200);
    expect([...astral].length).toBe(100);
    // Straddling the bound is what makes the two engines disagree; without it the case
    // would be measuring nothing but "a long string is long".
    expect(astral.length).toBeGreaterThan(bound!);
    expect([...astral].length).toBeLessThanOrEqual(bound!);

    expect(diverges("TerminalId", astral)).toEqual(DIVERGES);
    // Under the bound in both units, so both accept: the bound itself still travels.
    const short = "\u{1F600}".repeat(50);
    expect(short.length).toBeLessThanOrEqual(bound!);
    expect(diverges("TerminalId", short)).toEqual(AGREES);
  });

  /**
   * The number window `vectors/numbers.json` cannot cover, measured here instead.
   *
   * JSON has one number type and JavaScript has one too: a double. Between 2^53 and 2^63 a JSON
   * integer is a perfectly good `{"type": "integer"}` and is **not** representable as a double, so
   * `JSON.parse` rounds it to the nearest one and hands zod a value that validates. Go's
   * `json.Number` and Rust's `i64` both keep the exact digits, so the three peers agree that the
   * message is fine and disagree about what it says — for `PtyOutput.seq`, a stream position, and
   * for `PtySnapshot.seq`, which decides whether a delta is applied or discarded.
   *
   * A conformance vector cannot state this. The corpus is authored as JSON and this runner's own
   * loader rounds the vector's `input` on the way in, so the assertion would compare the rounded
   * value against itself and pass while measuring nothing. `numbers.json` therefore stops at the
   * two edges that *are* exact in all three (2^53 - 1, and 2^63 because a power of two is
   * representable) and points here for the interval between them.
   */
  it("rounds an integer above 2^53 before either engine sees it", () => {
    const sent = "9007199254740993"; // 2^53 + 1, one above the largest exact double
    const seq = (JSON.parse(`{"seq":${sent}}`) as { seq: number }).seq;
    // The rounding, first: what arrived is not what was sent, and nothing has objected yet.
    expect(String(seq)).not.toBe(sent);
    expect(seq).toBe(9007199254740992);
    expect(Number.isSafeInteger(seq)).toBe(false);

    const message = { type: "pty.output", sessionId: "s1", seq, dataB64: "" };
    // And both engines accept the rounded value, so no verdict anywhere records the loss.
    expect(diverges("PtyOutput", message)).toEqual(AGREES);
    // Nothing here can show the artifact holding the *exact* value, and the attempt is instructive
    // rather than a gap in the test: ajv runs on the same doubles zod does, and a `BigInt` is not a
    // `number` to it, so it refuses the only JavaScript type that could carry `sent`. The other
    // half of the divergence — Go and Rust keeping the digits — is measured where those languages
    // are: `a_json_integer_above_2_pow_53_keeps_its_digits` in
    // `crates/cadre-protocol/tests/generated_types.rs`.
    expect(artifactAccepts("Timestamp", BigInt(sent) as unknown as number)).toBe(false);
    // The boundary is where it is claimed to be: one below is exact, and stays exact.
    expect(String((JSON.parse('{"seq":9007199254740991}') as { seq: number }).seq)).toBe(
      "9007199254740991",
    );
  });
});
