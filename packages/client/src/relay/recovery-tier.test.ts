import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { switchToNormal, switchToSecure } from "./recovery-tier.js";

/**
 * Tier switching, where the interesting properties are all orderings and refusals.
 *
 * Runs under node rather than jsdom for the reason `recovery-rotation.test.ts` gives: argon2id and
 * jsdom's `TextEncoder` hand tweetnacl `Uint8Array`s from a foreign realm and its `instanceof`
 * check rejects them.
 *
 * @vitest-environment node
 */

// A real keypair, so `signingKeyMatchesPublicKey` is exercised rather than stubbed -- the mismatch
// guard is one of the two things this module is for.
const pair = generateSigningKeyPair();
const identity = { userId: "u-1", publicKey: pair.publicKey, secretKey: pair.secretKey };
const BASE = {
  relayUrl: "http://relay.test",
  identity,
  usk: pair.secretKey,
  expectedRecoveryPublicKey: pair.publicKey,
};

/**
 * Records the sequence of root-wrap calls, and remembers what was stored.
 *
 * The stored wrap matters because `switchToSecure` re-reads its own code wrap before returning the
 * code -- a fake that answered the GET with something else would report every switch as `raced`.
 * `racedWrap` is how a test makes that happen on purpose.
 */
function recordingFetch(overrides: Record<string, number> = {}, racedWrap?: string) {
  const calls: string[] = [];
  let stored: string | undefined;
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" }) };
    }
    if (url.endsWith("/auth/verify")) {
      return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
    }
    const method = init?.method ?? "GET";
    const path = url.replace("http://relay.test", "");
    calls.push(`${method} ${path}`);
    const status = overrides[`${method} ${path}`] ?? 204;
    if (method === "PUT" && status < 400) {
      stored = JSON.parse(init?.body as string).wrap as string;
    }
    // The override is consulted *before* the canned body, or a test that asks for a failing read
    // would silently get a successful one and pass for the wrong reason.
    if (method === "GET" && path.endsWith("/root-wrap/code") && status < 400) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ recoveryPublicKey: pair.publicKey, kind: "code", wrap: racedWrap ?? stored }),
      };
    }
    return { ok: status < 400, status, json: async () => ({ error: "refused" }) };
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("switchToSecure", () => {
  /*
   * **The ordering that matters.** Removing the password wrap first passes through a state where
   * nothing can open the root, and a crash in that window is permanent loss of every archive the
   * account owns.
   */
  it("stores the code wrap before removing the password wrap", async () => {
    const { impl, calls } = recordingFetch();

    const outcome = await switchToSecure(BASE, impl);

    expect(outcome.status).toBe("secure");
    expect(calls).toEqual([
      "PUT /auth/recovery/root-wrap/code",
      "DELETE /auth/recovery/root-wrap/password",
      // The confirmation read, which is what stops a code being displayed after something else
      // rewrote the wrap it belongs to.
      "GET /auth/recovery/root-wrap/code",
    ]);
  });

  /*
   * A rotation from another device landing between the PUT and the DELETE leaves the account
   * secure with a *different* code. Returning the code this call generated would hand the user a
   * dead passphrase and tell them nothing until the day they needed it.
   */
  it("reports a race rather than returning a code that is no longer the account's", async () => {
    const { impl } = recordingFetch({}, JSON.stringify({ salt: "x", nonce: "y", ciphertext: "z" }));

    const outcome = await switchToSecure(BASE, impl);

    expect(outcome.status).toBe("raced");
  });

  // A failed confirmation read is not evidence of a race, and reporting one for a switch that
  // succeeded would send the user chasing a problem they do not have.
  it("returns the code when the confirmation read itself fails", async () => {
    const { impl } = recordingFetch({ "GET /auth/recovery/root-wrap/code": 500 });

    const outcome = await switchToSecure(BASE, impl);

    expect(outcome.status).toBe("secure");
  });

  it("returns a code that looks like a recovery code", async () => {
    const { impl } = recordingFetch();
    const outcome = await switchToSecure(BASE, impl);
    if (outcome.status !== "secure") throw new Error(`unexpected ${outcome.status}`);
    expect(outcome.code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  });

  /*
   * A failed delete leaves both wraps, which is the safe place to fail -- the root is still
   * reachable and pressing the button again finishes the job. It must still surface: a user told
   * "you are in secure tier" while a password wrap survives has been told something false about
   * their own security.
   */
  it("surfaces a failure to remove the password wrap rather than claiming secure", async () => {
    const { impl } = recordingFetch({ "DELETE /auth/recovery/root-wrap/password": 500 });

    await expect(switchToSecure(BASE, impl)).rejects.toThrow();
  });

  // Nothing is generated or sent when there is no root to seal.
  it("refuses without a root, making no request", async () => {
    const { impl, calls } = recordingFetch();

    const outcome = await switchToSecure({ ...BASE, usk: undefined }, impl);

    expect(outcome.status).toBe("no-usk");
    expect(calls).toEqual([]);
  });

  /*
   * A stale root still produces a wrap the new code opens, so the crypto looks correct from here
   * while the secret inside opens none of the account's archives. Sealing it would replace a
   * working path with a confidently broken one.
   */
  it("refuses a root that is not the account's, making no request", async () => {
    const { impl, calls } = recordingFetch();
    const other = generateSigningKeyPair();

    const outcome = await switchToSecure({ ...BASE, usk: other.secretKey }, impl);

    expect(outcome.status).toBe("usk-mismatch");
    expect(calls).toEqual([]);
  });
});

describe("switchToNormal", () => {
  // Adds, never removes. An account in normal tier that also keeps a recovery code has two
  // independent ways to reach its root, and the tier claim is unaffected by the extra one.
  it("adds the password wrap and removes nothing", async () => {
    const { impl, calls } = recordingFetch();

    const outcome = await switchToNormal({ ...BASE, password: "pw" }, impl);

    expect(outcome.status).toBe("normal");
    expect(calls).toEqual(["PUT /auth/recovery/root-wrap/password"]);
  });

  // #872: the Settings switch is the one write an account that chose secure tier accepts, so it
  // has to say it is the explicit choice -- an automatic adoption never does.
  it("marks the password wrap as the user's explicit choice of normal tier", async () => {
    const { impl } = recordingFetch();

    await switchToNormal({ ...BASE, password: "pw" }, impl);

    const put = (impl as unknown as ReturnType<typeof vi.fn>).mock.calls.find(
      ([url, init]) => String(url).endsWith("/root-wrap/password") && (init as RequestInit)?.method === "PUT",
    );
    expect(JSON.parse(String((put?.[1] as RequestInit).body)).chooseNormalTier).toBe(true);
  });

  it("refuses a root that is not the account's, making no request", async () => {
    const { impl, calls } = recordingFetch();
    const other = generateSigningKeyPair();

    const outcome = await switchToNormal({ ...BASE, usk: other.secretKey, password: "pw" }, impl);

    expect(outcome.status).toBe("usk-mismatch");
    expect(calls).toEqual([]);
  });
});
