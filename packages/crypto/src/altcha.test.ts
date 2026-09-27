import { describe, expect, it } from "vitest";
import { decodeSolution, solveChallenge, type AltchaChallenge } from "./altcha.js";

/**
 * Emitted by the Go implementation, not by this one.
 *
 * `services/api/internal/altcha` with a pinned salt and a pinned number, printed once and
 * pasted here. That is what makes this a contract test rather than a round trip: a solver that
 * agrees only with itself passes every test it writes for itself, and the failure this guards
 * against -- hashing the salt without its trailing delimiter, or the number as something other
 * than decimal -- is exactly the kind that stays self-consistent.
 */
const GO_VECTOR: AltchaChallenge = {
  algorithm: "SHA-256",
  challenge: "65b6419289642272978875b1907f93ad13f1df41756e08f5999dbc880403c23c",
  maxnumber: 5000,
  salt: "2a2a2a2a2a2a2a2a2a2a2a2a?expires=1700000600&",
  signature: "28cdbee1d06a5bd1ec235fe7be8e80fa24438d8bf261fdb83a01da1c9eabcc89",
};

describe("solveChallenge", () => {
  it("finds the number the Go server planted", async () => {
    const result = await solveChallenge(GO_VECTOR);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const payload = decodeSolution(result.payload);
    // The salt and the signature are echoed untouched -- the server re-derives from them.
    expect(payload).toMatchObject({
      algorithm: "SHA-256",
      challenge: GO_VECTOR.challenge,
      salt: GO_VECTOR.salt,
      signature: GO_VECTOR.signature,
    });
    expect(typeof payload.number).toBe("number");
    expect(payload.number).toBeGreaterThanOrEqual(0);
    expect(payload.number).toBeLessThanOrEqual(GO_VECTOR.maxnumber);
  });

  it("carries no field the v1 payload does not have", async () => {
    // `maxnumber` is a challenge-only field. Echoing it back is harmless but wrong, and the
    // kind of wrong that goes unnoticed until a stricter verifier refuses it.
    const result = await solveChallenge(GO_VECTOR);
    if (!result.ok) throw new Error("the vector did not solve");
    expect(Object.keys(decodeSolution(result.payload)).sort()).toEqual([
      "algorithm",
      "challenge",
      "number",
      "salt",
      "signature",
    ]);
  });

  it("reports failure rather than looping forever when nothing solves it", async () => {
    const result = await solveChallenge({ ...GO_VECTOR, challenge: "00".repeat(32), maxnumber: 500 });
    expect(result.ok).toBe(false);
  });

  it("refuses an algorithm it does not implement", async () => {
    // The server only ever issues SHA-256. Anything else is a challenge from somewhere else,
    // and guessing at it would produce a payload that silently never verifies.
    const result = await solveChallenge({ ...GO_VECTOR, algorithm: "SHA-512" as "SHA-256" });
    expect(result.ok).toBe(false);
  });

  it("reports progress so a slow machine can show something moving", async () => {
    const seen: number[] = [];
    await solveChallenge({ ...GO_VECTOR }, { onProgress: (fraction) => seen.push(fraction) });
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...seen)).toBeLessThanOrEqual(1);
  });

  it("stops when asked to", async () => {
    // A user who closes the dialog mid-solve should not leave a worker hashing.
    const controller = new AbortController();
    controller.abort();
    const result = await solveChallenge(
      { ...GO_VECTOR, challenge: "00".repeat(32), maxnumber: 1_000_000 },
      { signal: controller.signal },
    );
    expect(result).toEqual({ ok: false, reason: "aborted" });
  });
});

describe("what solveChallenge refuses to attempt", () => {
  it("refuses an infinite search rather than hashing until the window closes", async () => {
    // `maxnumber` arrives in a type-cast JSON body, so a broken or hostile relay can send this.
    const result = await solveChallenge({ ...GO_VECTOR, maxnumber: Number.POSITIVE_INFINITY });
    expect(result).toEqual({ ok: false, reason: "unsupported" });
  });

  it("refuses a search far past any real challenge", async () => {
    const result = await solveChallenge({ ...GO_VECTOR, maxnumber: 1e18 });
    expect(result).toEqual({ ok: false, reason: "unsupported" });
  });

  it("still accepts upstream's default bound", async () => {
    // The guard must not refuse the number a real relay actually sends.
    const result = await solveChallenge({ ...GO_VECTOR, maxnumber: 1_000_000 });
    expect(result.ok).toBe(true);
  });
});
