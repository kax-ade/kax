import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair, b64 } from "@cadre/crypto";
import { listUsers } from "./shares.js";

const identity = (() => {
  const kp = generateSigningKeyPair();
  return { userId: "u-1", publicKey: kp.publicKey, secretKey: kp.secretKey };
})();

/** Fake relay: answers the auth handshake, then delegates by path. */
function fakeFetch(routes: Record<string, (init?: RequestInit) => { status?: number; body?: unknown }>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
    }
    if (url.endsWith("/auth/verify")) {
      return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
    }
    for (const [suffix, handler] of Object.entries(routes)) {
      if (url.endsWith(suffix)) {
        const out = handler(init);
        const status = out.status ?? 200;
        return { ok: status < 400, status, json: async () => out.body ?? {} };
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

/**
 * What is left of this file after the share writes moved to `relay/permissions.ts`.
 *
 * `listShares` and `createShare` went with `POST`/`DELETE /machines/:id/shares`; their cases now
 * live in `permissions.test.ts` against the routes that replaced them.
 */
describe("relay user directory", () => {
  it("lists users with the bearer token", async () => {
    let auth: string | undefined;
    const fetchImpl = fakeFetch({
      "/users": (init) => {
        auth = (init?.headers as Record<string, string>)?.authorization;
        return { body: [{ userId: "u-2", displayName: "Bea", online: true }] };
      },
    });
    const users = await listUsers("http://relay.test", identity, fetchImpl);
    expect(users).toEqual([{ userId: "u-2", displayName: "Bea", online: true }]);
    expect(auth).toBe("Bearer tok-1");
  });

  /**
   * A bare "listing users failed (403)" is what the person is left with otherwise: no relay
   * explanation and no hint whether waiting would help. Every wrapper in this directory goes
   * through `relayFailure` for that reason.
   */
  it("carries the relay's own explanation and the advice for the status", async () => {
    const forbidden = fakeFetch({ "/users": () => ({ status: 403, body: { error: "not in this org" } }) });
    await expect(listUsers("http://relay.test", identity, forbidden)).rejects.toThrow(
      "listing users failed (403): not in this org. Your account does not have permission for this",
    );
  });
});
