import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair, b64 } from "@cadre/crypto";
import { NotOwnerError, createShare, listShares, listUsers } from "./shares.js";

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

describe("relay shares REST", () => {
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

  it("lists shares and maps 401 to NotOwnerError", async () => {
    const ok = fakeFetch({
      "/machines/m-1/shares": () => ({ body: [{ machineId: "m-1", userId: "u-2", role: "observer", publicKey: "pk", displayName: "Bea" }] }),
    });
    const shares = await listShares("http://relay.test", identity, "m-1", ok);
    expect(shares).toEqual([{ machineId: "m-1", userId: "u-2", role: "observer", displayName: "Bea" }]);

    const denied = fakeFetch({ "/machines/m-1/shares": () => ({ status: 401, body: { error: "unauthorized" } }) });
    await expect(listShares("http://relay.test", identity, "m-1", denied)).rejects.toBeInstanceOf(NotOwnerError);
  });

  /**
   * `SharePanel` renders `err.message` into the panel verbatim, so a bare "listing shares failed
   * (503)" is what the person is left with: no relay explanation, and no hint that waiting is the
   * right move. Every other wrapper in this directory goes through `relayFailure`; these did not.
   */
  it("carries the relay's own explanation and the advice for the status", async () => {
    const down = fakeFetch({
      "/machines/m-1/shares": () => ({ status: 503, body: { error: "share store unavailable" } }),
    });
    await expect(listShares("http://relay.test", identity, "m-1", down)).rejects.toThrow(
      "listing shares failed (503): share store unavailable. The relay is unavailable; try again in a moment",
    );

    const forbidden = fakeFetch({ "/users": () => ({ status: 403, body: { error: "not in this org" } }) });
    await expect(listUsers("http://relay.test", identity, forbidden)).rejects.toThrow(
      "listing users failed (403): not in this org. Your account does not have permission for this",
    );

    const conflict = fakeFetch({ "/machines/m-1/shares": () => ({ status: 409, body: { error: "already shared" } }) });
    await expect(
      createShare("http://relay.test", identity, "m-1", "u-2", "observer", conflict),
    ).rejects.toThrow("share failed (409): already shared. It conflicts with something already on the relay");
  });

  it("creates a share with the right body and surfaces 401 as NotOwnerError", async () => {
    let posted: { body?: string; method?: string } = {};
    const fetchImpl = fakeFetch({
      "/machines/m-1/shares": (init) => {
        posted = { body: init?.body as string, method: init?.method };
        return { body: { machineId: "m-1", userId: "u-2", role: "collaborator" } };
      },
    });
    await createShare("http://relay.test", identity, "m-1", "u-2", "collaborator", fetchImpl);
    expect(posted.method).toBe("POST");
    expect(JSON.parse(posted.body!)).toEqual({ userId: "u-2", role: "collaborator" });

    const denied = fakeFetch({ "/machines/m-1/shares": () => ({ status: 401, body: {} }) });
    await expect(createShare("http://relay.test", identity, "m-1", "u-2", "observer", denied)).rejects.toBeInstanceOf(NotOwnerError);
  });
});
