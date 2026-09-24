import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchAltchaChallenge, solveForRegistration } from "./altcha.js";

/**
 * The proof of work, from the browser page's side.
 *
 * # The two things this has to get right, and neither is cosmetic
 *
 * 1. **A relay with no `ALTCHA_HMAC_KEY` must register normally.** Its challenge route is withdrawn
 *    -- `notServedHere`, which is a 501 -- and a client that read that as a failure would break
 *    every development deployment while looking like it had added a feature.
 * 2. **A relay that does gate registration must be answered with a *solved* proof.** The e2e proves
 *    the server accepts what this produces; what is testable here is that the payload is a real
 *    solution to the challenge that was served, which is the half a stubbed fetch can check.
 *
 * The vector below is the Go implementation's, from the same pinned pair as
 * `packages/crypto/src/altcha.test.ts`: a solver that only agrees with itself would pass a
 * round-trip test and fail in front of a user.
 */

const CHALLENGE = {
  algorithm: "SHA-256" as const,
  challenge: "65b6419289642272978875b1907f93ad13f1df41756e08f5999dbc880403c23c",
  maxnumber: 5000,
  // Verbatim: the digest covers the whole salt, `expires` included, so editing it breaks the vector.
  // The clock is injected instead (BEFORE_EXPIRY / AFTER_EXPIRY below).
  salt: "2a2a2a2a2a2a2a2a2a2a2a2a?expires=1700000600&",
  signature: "28cdbee1d06a5bd1ec235fe7be8e80fa24438d8bf261fdb83a01da1c9eabcc89",
};

const BEFORE_EXPIRY = () => 1_700_000_000_000;
const AFTER_EXPIRY = () => 1_700_000_601_000;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchAltchaChallenge", () => {
  it("returns the challenge a gating relay serves", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(CHALLENGE));
    await expect(fetchAltchaChallenge(fetchImpl as unknown as typeof fetch)).resolves.toEqual(CHALLENGE);
    // Same-origin and relative: this bundle has no base URL and every deployment serves it beside
    // the API. A test asserting an absolute URL would be asserting a design the pages do not have.
    expect(fetchImpl).toHaveBeenCalledWith("/auth/altcha/challenge", expect.objectContaining({ method: "GET" }));
  });

  it("reads 501 as 'this relay asks for no proof', not as a failure", async () => {
    // `notServedHere` is what an unconfigured deployment registers the route with.
    const fetchImpl = vi.fn(async () => new Response("not found", { status: 501 }));
    await expect(fetchAltchaChallenge(fetchImpl as unknown as typeof fetch)).resolves.toBeNull();
  });

  it("reads 404 the same way, because a proxy may answer it instead", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 404 }));
    await expect(fetchAltchaChallenge(fetchImpl as unknown as typeof fetch)).resolves.toBeNull();
  });

  it("throws on a relay that is gating but cannot be asked", async () => {
    // 500 is emphatically *not* the no-gate answer: registering without a proof here would be
    // refused by the relay a moment later, and the user would be told their details were wrong.
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 500 }));
    await expect(fetchAltchaChallenge(fetchImpl as unknown as typeof fetch)).rejects.toThrow("500");
  });
});

describe("solveForRegistration", () => {
  it("solves the challenge the relay served, and returns the payload to send", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(CHALLENGE)));
    const state = await solveForRegistration(fetch, BEFORE_EXPIRY);
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    // A base64 JSON object, upstream's v1 solution: the payload the relay verifies.
    const solution = JSON.parse(atob(state.payload));
    expect(solution).toMatchObject({
      algorithm: "SHA-256",
      challenge: CHALLENGE.challenge,
      salt: CHALLENGE.salt,
      signature: CHALLENGE.signature,
    });
    // The number Go's implementation planted in this vector.
    expect(solution.number).toBe(2602);
  });

  it("is disabled when the challenge route is withdrawn", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 501 })));
    await expect(solveForRegistration()).resolves.toEqual({ status: "disabled" });
  });

  it("is failed, not disabled, when the challenge cannot be fetched at all", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
    await expect(solveForRegistration()).resolves.toEqual({ status: "failed" });
  });

  it("is failed when the network refuses the challenge request", async () => {
    // Resolves rather than rejects, so a caller cannot leave the page at "loading" forever by
    // forgetting a `.catch`.
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    await expect(solveForRegistration()).resolves.toEqual({ status: "failed" });
  });

  it("is failed when the search finds nothing", async () => {
    // A digest nothing in the range produces: `maxnumber` bounds the search, so `not-found` is the
    // only outcome. The state matters because it is what stops the button lying about being ready.
    const impossible = { ...CHALLENGE, challenge: "00".repeat(32), maxnumber: 4 };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(impossible)));
    await expect(solveForRegistration()).resolves.toEqual({ status: "failed" });
  });

  it("refuses a search space the relay did not bound", async () => {
    // `maxnumber` arrives as unchecked JSON. `Infinity` is a worker hashing until the tab closes,
    // which is a page that looks hung rather than a relay that answered badly.
    const hostile = { ...CHALLENGE, maxnumber: Number.POSITIVE_INFINITY };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(hostile)));
    await expect(solveForRegistration()).resolves.toEqual({ status: "failed" });
  });

  it("reports a proof inside the expiry margin as stale, not ready", async () => {
    // Ten seconds left: a slow round trip would deliver it expired, and the user would be told to
    // retry for something they did not do. The margin is 30s (EXPIRY_MARGIN_MS).
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(CHALLENGE)));
    await expect(solveForRegistration(fetch, () => 1_700_000_590_000)).resolves.toEqual({ status: "stale" });
  });

  it("carries the salt's expiry on a ready proof, so the page can refresh it in time", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(CHALLENGE)));
    const state = await solveForRegistration(fetch, BEFORE_EXPIRY);
    expect(state).toMatchObject({ status: "ready", expiresAt: 1_700_000_600_000 });
  });

  it("stops searching when aborted, rather than hashing to the end of the range", async () => {
    // A digest nothing produces, over the relay's full default range: without the abort this is a
    // million SubtleCrypto calls. With it, the search ends at the next batch boundary.
    const unsolvable = { ...CHALLENGE, challenge: "00".repeat(32), maxnumber: 1_000_000 };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(unsolvable)));
    const controller = new AbortController();
    const started = Date.now();
    const pending = solveForRegistration(fetch, BEFORE_EXPIRY, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(pending).resolves.toEqual({ status: "failed" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("reports a proof whose salt has already expired as stale, not ready", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(CHALLENGE)));
    // A solution the relay would refuse as `altcha expired`. Reported as stale so the page offers a
    // fresh one, rather than as ready so the user submits into a refusal.
    await expect(solveForRegistration(fetch, AFTER_EXPIRY)).resolves.toEqual({ status: "stale" });
  });
});
