import { describe, expect, it, vi } from "vitest";
import { deleteOrgRecovery, getOrgRecoveryShareForMe, listOrgRecoveryShares, provisionOrgRecovery } from "./org-recovery.js";

const share = {
  id: "ors-1",
  workspaceId: "w-1",
  adminDeviceId: "d-1",
  threshold: 3,
  totalShares: 5,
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

describe("org recovery REST wrappers", () => {
  it("provisions org recovery with bearer auth", async () => {
    let request: { auth?: string; method?: string; body?: unknown } = {};
    const body = {
      orgRecoveryPublicKey: "OPK",
      threshold: 2,
      totalShares: 2,
      shares: [
        { adminDeviceId: "d-1", sealedShare: "s1", nonce: "n1", senderPublicKey: "spk1" },
        { adminDeviceId: "d-2", sealedShare: "s2", nonce: "n2", senderPublicKey: "spk2" },
      ],
    };
    const fetchImpl = fakeFetch({
      "http://relay.test/workspaces/w-1/org-recovery": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
          body: JSON.parse(String(init?.body)),
        };
        return { body: { ok: true } };
      },
    });

    await expect(provisionOrgRecovery("http://relay.test/", "tok-1", "w-1", body, fetchImpl)).resolves.toBeUndefined();
    expect(request).toEqual({ auth: "Bearer tok-1", method: "POST", body });
  });

  it("lists org recovery shares", async () => {
    let request: { auth?: string; method?: string } = {};
    const fetchImpl = fakeFetch({
      "http://relay.test/workspaces/w-1/org-recovery/shares": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
        };
        return { body: [share] };
      },
    });

    await expect(listOrgRecoveryShares("http://relay.test", "tok-1", "w-1", fetchImpl)).resolves.toEqual([share]);
    expect(request).toEqual({ auth: "Bearer tok-1", method: undefined });
  });

  it("gets caller admin device shares and maps 404 to null", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/workspaces/w-1/org-recovery/shares/me": () => ({ body: [share] }),
    });
    await expect(getOrgRecoveryShareForMe("http://relay.test", "tok-1", "w-1", fetchImpl)).resolves.toEqual([share]);

    const missing = fakeFetch({
      "http://relay.test/workspaces/w-1/org-recovery/shares/me": () => ({ status: 404, body: { error: "not found" } }),
    });
    await expect(getOrgRecoveryShareForMe("http://relay.test", "tok-1", "w-1", missing)).resolves.toBeNull();
  });

  it("deletes org recovery", async () => {
    let request: { auth?: string; method?: string } = {};
    const fetchImpl = fakeFetch({
      "http://relay.test/workspaces/w-1/org-recovery": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
        };
        return { body: { ok: true } };
      },
    });

    await expect(deleteOrgRecovery("http://relay.test", "tok-1", "w-1", fetchImpl)).resolves.toBeUndefined();
    expect(request).toEqual({ auth: "Bearer tok-1", method: "DELETE" });
  });

  // RecoveryConfigPanel renders err.message, and 403 is the everyday failure here:
  // only workspace admins may write org recovery material.
  const failures = [
    {
      what: "provisioning org recovery",
      url: "http://relay.test/workspaces/w-1/org-recovery",
      status: 403,
      reason: "forbidden",
      advice: "Your account does not have permission for this",
      call: (fetchImpl: typeof fetch) =>
        provisionOrgRecovery("http://relay.test", "tok-1", "w-1", { orgRecoveryPublicKey: "OPK", threshold: 2, totalShares: 2, shares: [] }, fetchImpl),
    },
    {
      what: "listing org recovery shares",
      url: "http://relay.test/workspaces/w-1/org-recovery/shares",
      status: 403,
      reason: "forbidden",
      advice: "Your account does not have permission for this",
      call: (fetchImpl: typeof fetch) => listOrgRecoveryShares("http://relay.test", "tok-1", "w-1", fetchImpl),
    },
    {
      what: "getting org recovery share",
      url: "http://relay.test/workspaces/w-1/org-recovery/shares/me",
      status: 401,
      reason: "unauthorized",
      advice: "Sign in to the relay again",
      call: (fetchImpl: typeof fetch) => getOrgRecoveryShareForMe("http://relay.test", "tok-1", "w-1", fetchImpl),
    },
    {
      what: "deleting org recovery",
      url: "http://relay.test/workspaces/w-1/org-recovery",
      status: 500,
      reason: "boom",
      advice: "The relay is unavailable; try again in a moment",
      call: (fetchImpl: typeof fetch) => deleteOrgRecovery("http://relay.test", "tok-1", "w-1", fetchImpl),
    },
  ];

  it.each(failures)("reports $what failing with $status", async ({ what, url, status, reason, advice, call }) => {
    const fetchImpl = fakeFetch({ [url]: () => ({ status, body: { error: reason } }) });

    await expect(call(fetchImpl)).rejects.toThrowError(new Error(`${what} failed (${status}): ${reason}. ${advice}`));
  });
});
