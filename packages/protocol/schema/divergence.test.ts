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
 * The divergences below are the artifact accepting what zod rejects — the forward-compatible
 * direction, harmless to the one-directional invariant (see "The direction of the residual
 * gap"). If one ever inverts, this test fails and the invariant has a second counterexample
 * beside gap 7.
 *
 * The last two cases are divergences zod 4 closed: string length in two units, and an integer
 * above 2^53 that both engines accepted after `JSON.parse` had rounded it (gap 8). They stay,
 * pinned as agreements, so either reopening is a failing test rather than a README that quietly
 * became true again.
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
const REFUSED = { zod: false, artifact: false };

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
    // zod 4 is RFC 3339 to the letter where zod 3 was looser: a colonless offset and a time without
    // seconds both parsed before the migration. Every producer writes `+hh:mm` and seconds.
    expect(diverges("Timestamp", "2026-01-01T00:00:00+0100")).toEqual(DIVERGES);
    expect(diverges("Timestamp", "2026-01-01T00:00Z")).toEqual(DIVERGES);
  });

  /**
   * The one case here in the *other* direction: zod accepts and the artifact refuses. zod 4 skips
   * an own `__proto__` key in a record without validating its value — its guard against prototype
   * pollution, where zod 3 assigned it and set the result's prototype — while `additionalProperties`
   * validates every key. No wire record is keyed by a name a peer could choose to be `__proto__`
   * (user ids, setting keys, env names), so it is pinned and listed beside gap 7 rather than closed.
   */
  it("drops a __proto__ record key the artifact still validates", () => {
    const message = JSON.parse('{"type":"mention.state","sessionId":"s1","pending":{"__proto__":0}}');
    expect(diverges("MentionState", message)).toEqual({ zod: true, artifact: false });
  });

  /**
   * Closed by zod 4, and kept so it cannot reopen unseen. JavaScript measures
   * `String.prototype.length` in UTF-16 code units and JSON Schema measures code points; zod 3
   * used the first, so 100 astral characters (200 units, 100 points) failed zod's `max(128)` on
   * `TerminalId` and passed the artifact's `maxLength: 128`. zod 4.6 counts code points too.
   *
   * The bound is read out of the artifact rather than written down, and the two counts are
   * asserted to straddle it, so the case stays a boundary case if `TerminalId`'s bound moves.
   */
  it("counts a string's length in code points, as the artifact does", () => {
    const bound = (artifact.$defs["TerminalId"] as { maxLength?: number }).maxLength;
    expect(bound).toBe(128);

    const astral = "\u{1F600}".repeat(100);
    expect(astral.length).toBe(200);
    expect([...astral].length).toBe(100);
    expect(astral.length).toBeGreaterThan(bound!);
    expect([...astral].length).toBeLessThanOrEqual(bound!);
    expect(diverges("TerminalId", astral)).toEqual(AGREES);

    // Past the bound in code points, both refuse: the bound itself still travels.
    expect(diverges("TerminalId", "\u{1F600}".repeat(bound! + 1))).toEqual(REFUSED);
  });

  /**
   * The number window `vectors/numbers.json` cannot cover, measured here instead.
   *
   * JSON has one number type and JavaScript has one too: a double. Between 2^53 and 2^63 a JSON
   * integer is **not** representable as a double, so `JSON.parse` rounds it to the nearest one —
   * for `PtyOutput.seq`, a stream position, and for `PtySnapshot.seq`, which decides whether a
   * delta is applied or discarded. Under zod 3 both engines then accepted the rounded value while
   * Go and Rust kept the exact digits, so three peers agreed the message was fine and disagreed
   * about what it said.
   *
   * zod 4's `.int()` is a safe integer and the artifact carries the matching `maximum`, so every
   * value the rounding can land on is past the bound and the message is refused instead.
   *
   * A conformance vector cannot state the rounding: this runner's own loader rounds the vector's
   * `input` on the way in, so the assertion would compare the rounded value against itself.
   */
  it("refuses an integer above 2^53 rather than reading a rounded one", () => {
    const sent = "9007199254740993"; // 2^53 + 1, one above the largest exact double
    const seq = (JSON.parse(`{"seq":${sent}}`) as { seq: number }).seq;
    // The rounding, first: what arrived is not what was sent, and nothing has objected yet.
    expect(String(seq)).not.toBe(sent);
    expect(seq).toBe(9007199254740992);
    expect(Number.isSafeInteger(seq)).toBe(false);

    const message = { type: "pty.output", sessionId: "s1", seq, dataB64: "" };
    // Both engines refuse it, so the loss is a refusal rather than a silent misread.
    expect(diverges("PtyOutput", message)).toEqual(REFUSED);
    // The boundary is where it is claimed to be: one below is exact, stays exact, and parses.
    const max = (JSON.parse('{"seq":9007199254740991}') as { seq: number }).seq;
    expect(String(max)).toBe("9007199254740991");
    expect(diverges("PtyOutput", { ...message, seq: max })).toEqual(AGREES);
  });
});
