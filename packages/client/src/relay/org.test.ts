import { b64, generateSigningKeyPair } from "@cadre/crypto";
import { describe, expect, it, vi } from "vitest";
import type { RelayUser } from "../store/store.js";
import {
  RelayOrgError,
  createCheckout,
  createOrgProject,
  createOrgWorkspace,
  deleteCheckout,
  deleteOrgProject,
  fetchOrgTree,
  renameOrgProject,
} from "./org.js";

const relayUser: RelayUser = (() => {
  const keyPair = generateSigningKeyPair();
  return {
    relayUrl: "http://relay.test",
    userId: "u-1",
    publicKey: keyPair.publicKey,
    secretKey: keyPair.secretKey,
    displayName: "A",
  };
})();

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

function authHeader(init?: RequestInit): string | undefined {
  const headers = init?.headers;
  if (headers instanceof Headers) return headers.get("authorization") ?? undefined;
  return (headers as Record<string, string> | undefined)?.authorization;
}

describe("relay org REST", () => {
  it("fetches the org tree with a bearer token", async () => {
    let auth: string | undefined;
    const tree = { workspaces: [] };
    const fetchImpl = fakeFetch({
      "/org": (init) => {
        auth = authHeader(init);
        return { body: tree };
      },
    });

    await expect(fetchOrgTree(relayUser, fetchImpl)).resolves.toEqual(tree);
    expect(auth).toBe("Bearer tok-1");
  });

  it("creates a checkout with the right method, body, and bearer token", async () => {
    let request: { auth?: string; body?: unknown; method?: string } = {};
    const checkout = {
      checkoutId: "co-1",
      projectId: "p-1",
      machineId: "m-1",
      path: "/repo/app",
      daemonProjectId: "dp-1",
      createdAt: new Date().toISOString(),
    };
    const fetchImpl = fakeFetch({
      "/projects/p-1/checkouts": (init) => {
        request = {
          auth: authHeader(init),
          body: JSON.parse(init!.body as string),
          method: init?.method,
        };
        return { body: checkout };
      },
    });

    await expect(createCheckout(relayUser, "p-1", { machineId: "m-1", path: "/repo/app", daemonProjectId: "dp-1" }, fetchImpl))
      .resolves.toEqual(checkout);
    expect(request).toEqual({
      auth: "Bearer tok-1",
      body: { machineId: "m-1", path: "/repo/app", daemonProjectId: "dp-1" },
      method: "POST",
    });
  });

  it("deletes a checkout with the right method and bearer token", async () => {
    let request: { auth?: string; method?: string } = {};
    const fetchImpl = fakeFetch({
      "/checkouts/co-1": (init) => {
        request = { auth: authHeader(init), method: init?.method };
        return { body: { ok: true } };
      },
    });

    await expect(deleteCheckout(relayUser, "co-1", fetchImpl)).resolves.toBeUndefined();
    expect(request).toEqual({ auth: "Bearer tok-1", method: "DELETE" });
  });

  it("creates org workspace and project nodes", async () => {
    const fetchImpl = fakeFetch({
      "/workspaces": (init) => {
        expect(authHeader(init)).toBe("Bearer tok-1");
        expect(init?.method).toBe("POST");
        expect(JSON.parse(init!.body as string)).toEqual({ name: "Core" });
        return { body: { workspaceId: "w-1", name: "Core", role: "owner", createdAt: "2026-06-25T00:00:00.000Z" } };
      },
      "/workspaces/w-1/projects": (init) => {
        expect(authHeader(init)).toBe("Bearer tok-1");
        expect(init?.method).toBe("POST");
        expect(JSON.parse(init!.body as string)).toEqual({ name: "App" });
        return { body: { projectId: "p-1", workspaceId: "w-1", name: "App", createdAt: "2026-06-25T00:00:00.000Z" } };
      },
    });

    await expect(createOrgWorkspace(relayUser, { name: "Core" }, fetchImpl)).resolves.toEqual({
      workspaceId: "w-1",
      name: "Core",
      role: "owner",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [],
    });
    await expect(createOrgProject(relayUser, "w-1", { name: "App" }, fetchImpl)).resolves.toEqual({
      projectId: "p-1",
      workspaceId: "w-1",
      name: "App",
      createdAt: "2026-06-25T00:00:00.000Z",
      checkouts: [],
    });
  });

  /*
    The rename, whose two easy mistakes are both in the request rather than in the response: `POST`
    (which is "create a project under this workspace" and would 405 here) and an unencoded id in the
    path. Asserted on the URL as well as the method for that second reason -- a project id is minted
    by the relay, but the *route* must be built the same way `deleteCheckout` builds its own.
  */
  it("renames an org project with PATCH, an encoded id and a bearer token", async () => {
    let request: { url?: string; auth?: string; method?: string; body?: unknown } = {};
    const renamed = {
      projectId: "p/1",
      workspaceId: "w-1",
      name: "Ledger",
      createdAt: "2026-06-25T00:00:00.000Z",
    };
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/challenge")) {
        return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
      }
      if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
      request = {
        url,
        auth: authHeader(init),
        method: init?.method,
        body: JSON.parse(init!.body as string),
      };
      return { ok: true, status: 200, json: async () => renamed };
    }) as unknown as typeof fetch;

    await expect(renameOrgProject(relayUser, "p/1", "Ledger", fetchImpl)).resolves.toEqual(renamed);
    expect(request).toEqual({
      url: "http://relay.test/projects/p%2F1",
      auth: "Bearer tok-1",
      method: "PATCH",
      body: { name: "Ledger" },
    });
  });

  // The same two easy mistakes as the rename: the method, and an id put in the path unencoded.
  it("deletes an org project with DELETE, an encoded id and a bearer token", async () => {
    let request: { url?: string; auth?: string; method?: string } = {};
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/challenge")) {
        return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
      }
      if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
      request = { url, auth: authHeader(init), method: init?.method };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }) as unknown as typeof fetch;

    await expect(deleteOrgProject(relayUser, "p/1", fetchImpl)).resolves.toBeUndefined();
    expect(request).toEqual({ url: "http://relay.test/projects/p%2F1", auth: "Bearer tok-1", method: "DELETE" });
  });

  it("throws on non-2xx responses", async () => {
    const fetchImpl = fakeFetch({
      "/org": () => ({ status: 500, body: { error: "boom" } }),
      "/projects/p-1/checkouts": () => ({ status: 400, body: { error: "bad request" } }),
      "/checkouts/co-1": () => ({ status: 401, body: { error: "unauthorized" } }),
      "/workspaces": () => ({ status: 409, body: { error: "duplicate" } }),
      "/workspaces/w-1/projects": () => ({ status: 403, body: { error: "forbidden" } }),
      "/projects/p-1": () => ({ status: 404, body: { error: "not found" } }),
    });

    await expect(fetchOrgTree(relayUser, fetchImpl)).rejects.toThrow(/fetch org tree failed \(500\)/);
    await expect(createCheckout(relayUser, "p-1", { machineId: "m-1", path: "/repo/app" }, fetchImpl)).rejects.toThrow(/create checkout failed \(400\)/);
    await expect(deleteCheckout(relayUser, "co-1", fetchImpl)).rejects.toThrow(/delete checkout failed \(401\)/);
    await expect(createOrgWorkspace(relayUser, { name: "Core" }, fetchImpl)).rejects.toThrow(/create workspace failed \(409\)/);
    await expect(createOrgProject(relayUser, "w-1", { name: "App" }, fetchImpl)).rejects.toThrow(/create project failed \(403\)/);
    await expect(deleteOrgProject(relayUser, "p-1", fetchImpl)).rejects.toThrow(/delete project failed \(404\)/);
  });

  /*
    The body a refusal carries, which used to be thrown away.

    `jsonRequest` reported the status and nothing else, so `{"error": "folder already checked out"}`
    reached the reader as `create checkout failed (409)`. Two things went with it: the relay's own
    sentence -- the only part a reader can act on -- and the `projectId`/`projectName`/`checkoutId`
    that `POST /checkouts` answers 409 with *precisely* so the client can offer to move the folder
    without a second round trip (#379, #383).
  */
  it("carries the relay's own sentence, the status and the parsed body", async () => {
    const fetchImpl = fakeFetch({
      "/projects/p-1/checkouts": () => ({
        status: 409,
        body: {
          error: "folder already checked out",
          projectId: "op-holder",
          projectName: "cadre",
          checkoutId: "co-9",
        },
      }),
    });

    const failure = await createCheckout(relayUser, "p-1", { machineId: "m-1", path: "/repo/app" }, fetchImpl)
      .then(() => undefined, (err: unknown) => err);

    expect(failure).toBeInstanceOf(RelayOrgError);
    const error = failure as RelayOrgError;
    expect(error.status).toBe(409);
    expect(error.detail).toBe("folder already checked out");
    // The message is what a notice line renders, so the sentence has to be in it -- and the label
    // stays, because one notice reports several different calls.
    expect(error.message).toContain("folder already checked out");
    expect(error.message).toContain("create checkout");
    expect(error.body).toMatchObject({ projectId: "op-holder", projectName: "cadre", checkoutId: "co-9" });
  });

  /*
    A refusal that names no holder is ordinary, not malformed. `writeFolderAlreadyCheckedOut` omits
    those three fields when it cannot name the holder, so their absence must read as "not disclosed".
  */
  it("accepts a refusal that names no holder", async () => {
    const fetchImpl = fakeFetch({
      "/projects/p-1/checkouts": () => ({ status: 409, body: { error: "folder already checked out" } }),
    });

    const error = (await createCheckout(relayUser, "p-1", { machineId: "m-1", path: "/repo/app" }, fetchImpl)
      .then(() => undefined, (err: unknown) => err)) as RelayOrgError;

    expect(error.detail).toBe("folder already checked out");
    expect(error.body.projectName).toBeUndefined();
  });

  /*
    A body that is not JSON at all -- a proxy's HTML error page, a 502 with nothing in it. The status
    is the only fact there is, and losing it to a parse exception would replace a useful failure with
    an unrelated one.
  */
  it("still reports the status when the body cannot be parsed", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) {
        return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
      }
      if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
      return { ok: false, status: 502, json: async () => { throw new SyntaxError("Unexpected token <"); } };
    }) as unknown as typeof fetch;

    const error = (await fetchOrgTree(relayUser, fetchImpl)
      .then(() => undefined, (err: unknown) => err)) as RelayOrgError;

    expect(error).toBeInstanceOf(RelayOrgError);
    expect(error.status).toBe(502);
    expect(error.detail).toBeUndefined();
    expect(error.message).toContain("502");
  });
});
