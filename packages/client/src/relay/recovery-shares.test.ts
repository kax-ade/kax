import { describe, expect, it, vi } from "vitest";
import { deleteGuardianShares, getGuardianShareFor, listGuardianShares, provisionGuardianShares } from "./recovery-shares.js";

const share = {
  id: "rs-1",
  userId: "u-1",
  guardianDeviceId: "d-1",
  threshold: 2,
  totalShares: 3,
  sealedShare: "sealed",
  nonce: "nonce",
  senderPublicKey: "sender",
};

function fakeFetch(routes: Record<string, (init?: RequestInit) => { status?: number; body?: unknown }>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    for (const [expectedUrl, handler] of Object.entries(routes)) {
      if (url === expectedUrl) {
        const out = handler(init);
        const status = out.status ?? 200;
        return { ok: status < 400, status, json: async () => out.body ?? {} };
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

describe("guardian recovery share REST wrappers", () => {
  it("provisions guardian shares with bearer auth", async () => {
    let request: { auth?: string; method?: string; body?: unknown } = {};
    const body = {
      userId: "u-1",
      threshold: 2,
      totalShares: 2,
      shares: [
        { guardianDeviceId: "d-1", sealedShare: "s1", nonce: "n1", senderPublicKey: "spk1" },
        { guardianDeviceId: "d-2", sealedShare: "s2", nonce: "n2", senderPublicKey: "spk2" },
      ],
    };
    const fetchImpl = fakeFetch({
      "http://relay.test/auth/recovery/shares": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
          body: JSON.parse(String(init?.body)),
        };
        return { body: { ok: true } };
      },
    });

    await expect(provisionGuardianShares("http://relay.test/", "tok-1", body, fetchImpl)).resolves.toBeUndefined();
    expect(request).toEqual({ auth: "Bearer tok-1", method: "POST", body });
  });

  it("lists guardian shares", async () => {
    let request: { auth?: string; method?: string } = {};
    const fetchImpl = fakeFetch({
      "http://relay.test/auth/recovery/shares": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
        };
        return { body: [share] };
      },
    });

    await expect(listGuardianShares("http://relay.test", "tok-1", fetchImpl)).resolves.toEqual([share]);
    expect(request).toEqual({ auth: "Bearer tok-1", method: undefined });
  });

  it("gets caller device shares for a target user and maps 404 to null", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/auth/recovery/shares/u-1": () => ({ body: [share] }),
    });
    await expect(getGuardianShareFor("http://relay.test", "tok-1", "u-1", fetchImpl)).resolves.toEqual([share]);

    const missing = fakeFetch({
      "http://relay.test/auth/recovery/shares/u-1": () => ({ status: 404, body: { error: "not found" } }),
    });
    await expect(getGuardianShareFor("http://relay.test", "tok-1", "u-1", missing)).resolves.toBeNull();
  });

  it("deletes guardian shares", async () => {
    let request: { auth?: string; method?: string } = {};
    const fetchImpl = fakeFetch({
      "http://relay.test/auth/recovery/shares": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
        };
        return { body: { ok: true } };
      },
    });

    await expect(deleteGuardianShares("http://relay.test", "tok-1", fetchImpl)).resolves.toBeUndefined();
    expect(request).toEqual({ auth: "Bearer tok-1", method: "DELETE" });
  });

  // RecoveryConfigPanel renders err.message; a stale token (401) or a rejected
  // threshold (400) is what a person actually hits here.
  const failures = [
    {
      what: "provisioning guardian recovery shares",
      url: "http://relay.test/auth/recovery/shares",
      status: 400,
      reason: "bad request",
      suffix: "bad request",
      call: (fetchImpl: typeof fetch) =>
        provisionGuardianShares("http://relay.test", "tok-1", { userId: "u-1", threshold: 2, totalShares: 2, shares: [] }, fetchImpl),
    },
    {
      what: "listing guardian recovery shares",
      url: "http://relay.test/auth/recovery/shares",
      status: 401,
      reason: "unauthorized",
      suffix: "unauthorized. Sign in to the relay again",
      call: (fetchImpl: typeof fetch) => listGuardianShares("http://relay.test", "tok-1", fetchImpl),
    },
    {
      what: "getting guardian recovery share",
      url: "http://relay.test/auth/recovery/shares/u-1",
      status: 403,
      reason: "forbidden",
      suffix: "forbidden. Your account does not have permission for this",
      call: (fetchImpl: typeof fetch) => getGuardianShareFor("http://relay.test", "tok-1", "u-1", fetchImpl),
    },
    {
      what: "deleting guardian recovery shares",
      url: "http://relay.test/auth/recovery/shares",
      status: 502,
      reason: "bad gateway",
      suffix: "bad gateway. The relay is unavailable; try again in a moment",
      call: (fetchImpl: typeof fetch) => deleteGuardianShares("http://relay.test", "tok-1", fetchImpl),
    },
  ];

  it.each(failures)("reports $what failing with $status", async ({ what, url, status, reason, suffix, call }) => {
    const fetchImpl = fakeFetch({ [url]: () => ({ status, body: { error: reason } }) });

    await expect(call(fetchImpl)).rejects.toThrowError(new Error(`${what} failed (${status}): ${suffix}`));
  });
});
