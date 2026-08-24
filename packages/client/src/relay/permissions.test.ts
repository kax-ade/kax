import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair, b64 } from "@cadre/crypto";
import { NotOwnerError } from "./shares.js";
import { readMachinePermissions, writeMachineRoleGrid, writeMachineUserPermission } from "./permissions.js";

const identity = (() => {
  const kp = generateSigningKeyPair();
  return { userId: "u-1", publicKey: kp.publicKey, secretKey: kp.secretKey };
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

const permissions = {
  machineId: "m-1",
  workspaceId: "w-1",
  roles: { owner: "write", admin: "write", member: "read", viewer: "read" },
  users: [
    { userId: "u-2", displayName: "Bea", workspaceRole: "member", grant: null, effective: "read" },
    { userId: "u-3", displayName: "Cal", workspaceRole: "admin", grant: "none", effective: "none" },
  ],
};

describe("machine permissions REST", () => {
  it("reads the grid, the people and the resolved answer", async () => {
    let auth: string | undefined;
    const fetchImpl = fakeFetch({
      "/machines/m-1/permissions": (init) => {
        auth = (init?.headers as Record<string, string>)?.authorization;
        return { body: permissions };
      },
    });
    const read = await readMachinePermissions("http://relay.test", identity, "m-1", fetchImpl);
    expect(auth).toBe("Bearer tok-1");
    // `grant: null` is inherit and `effective` is the relay's own resolution; both have to survive
    // the wrapper, because the pane renders the control from one and the consequence from the other.
    expect(read.users[0]).toEqual({
      userId: "u-2", displayName: "Bea", workspaceRole: "member", grant: null, effective: "read",
    });
    expect(read.roles.member).toBe("read");
  });

  it("sends the whole grid, flat, on a PUT", async () => {
    let sent: { method?: string; body?: string } = {};
    const fetchImpl = fakeFetch({
      "/machines/m-1/permissions/roles": (init) => {
        sent = { method: init?.method, body: init?.body as string };
        return { body: { ok: true } };
      },
    });
    await writeMachineRoleGrid("http://relay.test", identity, "m-1",
      { owner: "write", admin: "none", member: "read", viewer: "read" }, fetchImpl);
    expect(sent.method).toBe("PUT");
    // Flat, not wrapped in `{ roles }`: the relay decodes bodies by exact member name through
    // `jsonx`, which reads strings rather than nested objects.
    expect(JSON.parse(sent.body!)).toEqual({ owner: "write", admin: "none", member: "read", viewer: "read" });
  });

  it("sends one person's setting, inherit included", async () => {
    let sent: { method?: string; body?: string; url?: string } = {};
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/challenge")) {
        return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
      }
      if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
      sent = { method: init?.method, body: init?.body as string, url };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }) as unknown as typeof fetch;

    await writeMachineUserPermission("http://relay.test", identity, "m-1", "u-2", "inherit", fetchImpl);
    expect(sent.method).toBe("PUT");
    expect(sent.url).toBe("http://relay.test/machines/m-1/permissions/users/u-2");
    expect(JSON.parse(sent.body!)).toEqual({ permission: "inherit" });
  });

  /**
   * The relay answers "not the owner", "no such machine" and "your token expired" with one uniform
   * 401 so machine ids cannot be enumerated. All three calls must model that as a *state* rather
   * than an error string, or the pane renders "unauthorized (401)" where it should say who may
   * manage this machine.
   */
  it("maps 401 to NotOwnerError on every call", async () => {
    const denied = (suffix: string) => fakeFetch({ [suffix]: () => ({ status: 401, body: { error: "unauthorized" } }) });
    await expect(readMachinePermissions("http://relay.test", identity, "m-1", denied("/permissions")))
      .rejects.toBeInstanceOf(NotOwnerError);
    await expect(writeMachineRoleGrid("http://relay.test", identity, "m-1",
      { owner: "write", admin: "write", member: "read", viewer: "read" }, denied("/permissions/roles")))
      .rejects.toBeInstanceOf(NotOwnerError);
    await expect(writeMachineUserPermission("http://relay.test", identity, "m-1", "u-2", "write",
      denied("/permissions/users/u-2"))).rejects.toBeInstanceOf(NotOwnerError);
  });

  it("carries the relay's own explanation for every other failure", async () => {
    const down = fakeFetch({
      "/machines/m-1/permissions": () => ({ status: 503, body: { error: "permissions store unavailable" } }),
    });
    await expect(readMachinePermissions("http://relay.test", identity, "m-1", down)).rejects.toThrow(
      "reading this machine's permissions failed (503): permissions store unavailable. " +
        "The relay is unavailable; try again in a moment",
    );

    const refused = fakeFetch({
      "/machines/m-1/permissions/users/u-2": () => ({ status: 400, body: { error: "bad request" } }),
    });
    await expect(
      writeMachineUserPermission("http://relay.test", identity, "m-1", "u-2", "write", refused),
    ).rejects.toThrow("saving this person's permission failed (400): bad request");
  });
});
