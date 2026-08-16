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
 * Every case below is the artifact accepting what zod rejects — the forward-compatible
 * direction, harmless to the one-directional invariant (see "The direction of the residual
 * gap"). If one ever inverts, this test fails and the invariant has a second counterexample
 * beside gap 7.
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
});
