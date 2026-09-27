import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair, b64 } from "@cadre/crypto";
import {
  deleteRootWrap,
  getRecoveryCodeWrap,
  getRecoveryStatus,
  getRecoveryWrap,
  getRootWrap,
  postRecoveryWrap,
  provisionRecovery,
  putRootWrap,
} from "./recovery.js";

const identity = (() => {
  const kp = generateSigningKeyPair();
  return { userId: "u-1", publicKey: kp.publicKey, secretKey: kp.secretKey };
})();

/** Fake relay: answers the auth handshake, then delegates by path. */
function fakeFetch(routes: Record<string, (url: string, init?: RequestInit) => { status?: number; body?: unknown }>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
    }
    if (url.endsWith("/auth/verify")) {
      return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
    }
    for (const [suffix, handler] of Object.entries(routes)) {
      if (url.endsWith(suffix)) {
        const out = handler(url, init);
        const status = out.status ?? 200;
        return { ok: status < 400, status, json: async () => out.body ?? {} };
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

describe("relay recovery REST", () => {
  it("provisions recovery material with the right body", async () => {
    let request: { auth?: string; body?: string; method?: string; url?: string } = {};
    const fetchImpl = fakeFetch({
      "/auth/recovery/provision": (url, init) => {
        request = {
          auth: (init?.headers as Record<string, string>)?.authorization,
          body: init?.body as string,
          method: init?.method,
          url,
        };
        return { body: { ok: true } };
      },
    });
    const body = {
      recoveryPublicKey: "UPK",
      recoveryCodeWrap: "{\"salt\":\"s\",\"nonce\":\"n\",\"ciphertext\":\"c\"}",
      deviceWraps: [{ deviceId: "dev1", boxed: "boxed", nonce: "nonce", senderPublicKey: "UPK" }],
    };

    await provisionRecovery("http://relay.test", identity, body, fetchImpl);

    expect(request).toEqual({
      auth: "Bearer tok-1",
      body: JSON.stringify(body),
      method: "POST",
      url: "http://relay.test/auth/recovery/provision",
    });
  });

  it("gets recovery status", async () => {
    let request: { auth?: string; method?: string; url?: string } = {};
    const fetchImpl = fakeFetch({
      "/auth/recovery/status": (url, init) => {
        request = {
          auth: (init?.headers as Record<string, string>)?.authorization,
          method: init?.method,
          url,
        };
        return { body: { provisioned: true, recoveryPublicKey: "UPK", devicesMissingWrap: ["dev2"] } };
      },
    });

    const status = await getRecoveryStatus("http://relay.test", identity, fetchImpl);

    expect(status).toEqual({ provisioned: true, recoveryPublicKey: "UPK", devicesMissingWrap: ["dev2"] });
    expect(request).toEqual({
      auth: "Bearer tok-1",
      method: undefined,
      url: "http://relay.test/auth/recovery/status",
    });
  });

  it("gets a device recovery wrap and maps 404 to null", async () => {
    let request: { auth?: string; method?: string; url?: string } = {};
    const ok = fakeFetch({
      "/auth/recovery/wrap/dev1": (url, init) => {
        request = {
          auth: (init?.headers as Record<string, string>)?.authorization,
          method: init?.method,
          url,
        };
        return { body: { recoveryPublicKey: "UPK", boxed: "boxed", nonce: "nonce", senderPublicKey: "UPK" } };
      },
    });

    await expect(getRecoveryWrap("http://relay.test", identity, "dev1", ok)).resolves.toEqual({
      recoveryPublicKey: "UPK",
      boxed: "boxed",
      nonce: "nonce",
      senderPublicKey: "UPK",
    });
    expect(request).toEqual({
      auth: "Bearer tok-1",
      method: undefined,
      url: "http://relay.test/auth/recovery/wrap/dev1",
    });

    const missing = fakeFetch({ "/auth/recovery/wrap/dev1": () => ({ status: 404, body: { error: "not found" } }) });
    await expect(getRecoveryWrap("http://relay.test", identity, "dev1", missing)).resolves.toBeNull();
  });

  it("posts a device recovery wrap with the right body", async () => {
    let request: { auth?: string; body?: string; method?: string; url?: string } = {};
    const fetchImpl = fakeFetch({
      "/auth/recovery/wrap": (url, init) => {
        request = {
          auth: (init?.headers as Record<string, string>)?.authorization,
          body: init?.body as string,
          method: init?.method,
          url,
        };
        return { body: { ok: true } };
      },
    });
    const wrap = { deviceId: "dev2", boxed: "boxed", nonce: "nonce", senderPublicKey: "UPK" };

    await postRecoveryWrap("http://relay.test", identity, wrap, fetchImpl);

    expect(request).toEqual({
      auth: "Bearer tok-1",
      body: JSON.stringify(wrap),
      method: "POST",
      url: "http://relay.test/auth/recovery/wrap",
    });
  });

  it("gets the recovery code wrap and maps 404 to null", async () => {
    let request: { auth?: string; method?: string; url?: string } = {};
    const ok = fakeFetch({
      "/auth/recovery/code-wrap": (url, init) => {
        request = {
          auth: (init?.headers as Record<string, string>)?.authorization,
          method: init?.method,
          url,
        };
        return { body: { recoveryPublicKey: "UPK", recoveryCodeWrap: "{\"salt\":\"s\",\"nonce\":\"n\",\"ciphertext\":\"c\"}" } };
      },
    });

    await expect(getRecoveryCodeWrap("http://relay.test", identity, ok)).resolves.toEqual({
      recoveryPublicKey: "UPK",
      recoveryCodeWrap: "{\"salt\":\"s\",\"nonce\":\"n\",\"ciphertext\":\"c\"}",
    });
    expect(request).toEqual({
      auth: "Bearer tok-1",
      method: undefined,
      url: "http://relay.test/auth/recovery/code-wrap",
    });

    const missing = fakeFetch({ "/auth/recovery/code-wrap": () => ({ status: 404, body: { error: "not found" } }) });
    await expect(getRecoveryCodeWrap("http://relay.test", identity, missing)).resolves.toBeNull();
  });

  // LoginPanel renders err.message straight into the panel, so each of these has to
  // carry the status, the relay's own reason, and what the person can do about it.
  const failures = [
    {
      what: "provisioning recovery",
      suffix: "/auth/recovery/provision",
      status: 403,
      reason: "forbidden",
      advice: "Your account does not have permission for this",
      call: (fetchImpl: typeof fetch) =>
        provisionRecovery("http://relay.test", identity, { recoveryPublicKey: "UPK", recoveryCodeWrap: "{}", deviceWraps: [] }, fetchImpl),
    },
    {
      what: "getting recovery status",
      suffix: "/auth/recovery/status",
      status: 503,
      reason: "unavailable",
      advice: "The relay is unavailable; try again in a moment",
      call: (fetchImpl: typeof fetch) => getRecoveryStatus("http://relay.test", identity, fetchImpl),
    },
    {
      what: "getting recovery wrap",
      suffix: "/auth/recovery/wrap/dev1",
      status: 401,
      reason: "unauthorized",
      advice: "Sign in to the relay again",
      call: (fetchImpl: typeof fetch) => getRecoveryWrap("http://relay.test", identity, "dev1", fetchImpl),
    },
    {
      what: "posting recovery wrap",
      suffix: "/auth/recovery/wrap",
      status: 409,
      reason: "conflict",
      advice: "It conflicts with something already on the relay; reload and try again",
      call: (fetchImpl: typeof fetch) =>
        postRecoveryWrap("http://relay.test", identity, { deviceId: "dev2", boxed: "b", nonce: "n", senderPublicKey: "UPK" }, fetchImpl),
    },
    {
      what: "getting recovery code wrap",
      suffix: "/auth/recovery/code-wrap",
      status: 429,
      reason: "rate limited",
      advice: "Too many requests; wait a moment and retry",
      call: (fetchImpl: typeof fetch) => getRecoveryCodeWrap("http://relay.test", identity, fetchImpl),
    },
  ];

  it.each(failures)("reports $what failing with $status", async ({ what, suffix, status, reason, advice, call }) => {
    const fetchImpl = fakeFetch({ [suffix]: () => ({ status, body: { error: reason } }) });

    await expect(call(fetchImpl)).rejects.toThrowError(new Error(`${what} failed (${status}): ${reason}. ${advice}`));
  });

  it("still names the call when the relay sends no reason", async () => {
    const fetchImpl = fakeFetch({ "/auth/recovery/status": () => ({ status: 418, body: {} }) });

    await expect(getRecoveryStatus("http://relay.test", identity, fetchImpl)).rejects.toThrowError(
      new Error("getting recovery status failed (418)"),
    );
  });

  // A 404 is the ordinary answer for an account that has no wrap of that kind -- which is every
  // account that predates root wraps -- so it must be `null` rather than a throw. A caller forced
  // to catch the common case would end up catching the uncommon ones with it.
  it("maps a missing root wrap to null rather than throwing", async () => {
    const fetchImpl = fakeFetch({ "/auth/recovery/root-wrap/password": () => ({ status: 404 }) });

    await expect(getRootWrap("http://relay.test", identity, "password", fetchImpl)).resolves.toBeNull();
  });

  it("gets a root wrap by kind", async () => {
    let request: { auth?: string; url?: string } = {};
    const fetchImpl = fakeFetch({
      "/auth/recovery/root-wrap/password": (url, init) => {
        request = { auth: (init?.headers as Record<string, string>)?.authorization, url };
        return { body: { recoveryPublicKey: "UPK", kind: "password", wrap: "WRAP" } };
      },
    });

    const wrap = await getRootWrap("http://relay.test", identity, "password", fetchImpl);

    expect(wrap).toEqual({ recoveryPublicKey: "UPK", kind: "password", wrap: "WRAP" });
    expect(request).toEqual({ auth: "Bearer tok-1", url: "http://relay.test/auth/recovery/root-wrap/password" });
  });

  // The body carries the wrap and nothing else. A `recoveryPublicKey` here would orphan every
  // ArchiveKeyWrap the account owns, so the absence is the safety property -- asserted rather
  // than trusted, since this is the request a future field would be added to.
  it("puts a root wrap with only the wrap in the body", async () => {
    let request: { body?: string; method?: string; url?: string } = {};
    const fetchImpl = fakeFetch({
      "/auth/recovery/root-wrap/code": (url, init) => {
        request = { body: init?.body as string, method: init?.method, url };
        return { status: 204 };
      },
    });

    await putRootWrap("http://relay.test", identity, "code", "WRAP", fetchImpl);

    expect(request).toEqual({
      body: JSON.stringify({ wrap: "WRAP" }),
      method: "PUT",
      url: "http://relay.test/auth/recovery/root-wrap/code",
    });
  });

  // The relay's 409 for "that is the last wrap" must surface. Removing it would destroy every
  // archive the account owns, so a caller that hits this has the tier-switch ordering backwards
  // and needs to know now rather than months later.
  it("throws when the relay refuses to remove the last root wrap", async () => {
    const fetchImpl = fakeFetch({
      "/auth/recovery/root-wrap/code": () => ({ status: 409, body: { error: "that is the only remaining wrap" } }),
    });

    await expect(deleteRootWrap("http://relay.test", identity, "code", fetchImpl)).rejects.toThrowError(
      /removing a root wrap failed \(409\)/,
    );
  });

  it("deletes a root wrap by kind", async () => {
    let request: { method?: string; url?: string } = {};
    const fetchImpl = fakeFetch({
      "/auth/recovery/root-wrap/password": (url, init) => {
        request = { method: init?.method, url };
        return { status: 204 };
      },
    });

    await deleteRootWrap("http://relay.test", identity, "password", fetchImpl);

    expect(request).toEqual({ method: "DELETE", url: "http://relay.test/auth/recovery/root-wrap/password" });
  });
});
