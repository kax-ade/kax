import { b64, generateSigningKeyPair } from "@cadre/crypto";
import { describe, expect, it, vi } from "vitest";
import type { RelayUser } from "../store/store.js";
import {
  createCheckout,
  createOrgProject,
  createOrgWorkspace,
  deleteCheckout,
  fetchOrgTree,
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

  it("throws on non-2xx responses", async () => {
    const fetchImpl = fakeFetch({
      "/org": () => ({ status: 500, body: { error: "boom" } }),
      "/projects/p-1/checkouts": () => ({ status: 400, body: { error: "bad request" } }),
      "/checkouts/co-1": () => ({ status: 401, body: { error: "unauthorized" } }),
      "/workspaces": () => ({ status: 409, body: { error: "duplicate" } }),
      "/workspaces/w-1/projects": () => ({ status: 403, body: { error: "forbidden" } }),
    });

    await expect(fetchOrgTree(relayUser, fetchImpl)).rejects.toThrow(/fetch org tree failed \(500\)/);
    await expect(createCheckout(relayUser, "p-1", { machineId: "m-1", path: "/repo/app" }, fetchImpl)).rejects.toThrow(/create checkout failed \(400\)/);
    await expect(deleteCheckout(relayUser, "co-1", fetchImpl)).rejects.toThrow(/delete checkout failed \(401\)/);
    await expect(createOrgWorkspace(relayUser, { name: "Core" }, fetchImpl)).rejects.toThrow(/create workspace failed \(409\)/);
    await expect(createOrgProject(relayUser, "w-1", { name: "App" }, fetchImpl)).rejects.toThrow(/create project failed \(403\)/);
  });
});
