import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type AppDeps } from "./app.js";
import { RelayAuth } from "./auth.js";
import { ConsoleEmailTransport } from "./email.js";
import { InMemoryRelayStore } from "./store.js";

function makeDeps(overrides: Partial<AppDeps> = {}): AppDeps & { store: InMemoryRelayStore } {
  const store = new InMemoryRelayStore();
  return {
    auth: new RelayAuth(new TextEncoder().encode("a".repeat(32))),
    shareEvents: new EventEmitter(),
    email: new ConsoleEmailTransport(() => {}),
    requireEmailVerification: false,
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 2_592_000,
    webBaseUrl: "http://test",
    inviteTtlMs: 60_000,
    online: new Set(),
    advertisements: new Map(),
    presence: { listOnline: async () => [] } as any,
    ...overrides,
    store,
  };
}

async function loggedIn(app: FastifyInstance, email: string, displayName = "User"): Promise<{ token: string; userId: string }> {
  const register = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "longpass1", displayName },
  });
  expect(register.statusCode).toBe(200);

  const login = await app.inject({
    method: "POST",
    url: "/auth/login",
    payload: { email, password: "longpass1" },
  });
  expect(login.statusCode).toBe(200);

  return { token: login.json().token, userId: register.json().userId };
}

async function createWorkspace(app: FastifyInstance, token: string): Promise<string> {
  const create = await app.inject({
    method: "POST",
    url: "/workspaces",
    headers: { authorization: `Bearer ${token}` },
    payload: { name: "Core" },
  });
  expect(create.statusCode).toBe(200);
  return create.json().workspaceId;
}

async function addMember(app: FastifyInstance, token: string, workspaceId: string, userId: string, role: "admin" | "member") {
  const add = await app.inject({
    method: "POST",
    url: `/workspaces/${workspaceId}/members`,
    headers: { authorization: `Bearer ${token}` },
    payload: { userId, role },
  });
  expect(add.statusCode).toBe(200);
}

function provisionPayload(devices: string[]) {
  return {
    orgRecoveryPublicKey: "OPK",
    threshold: 3,
    totalShares: devices.length,
    shares: devices.map((deviceId, index) => ({
      adminDeviceId: deviceId,
      sealedShare: `share-${index}`,
      nonce: `nonce-${index}`,
      senderPublicKey: `sender-${index}`,
    })),
  };
}

describe("org recovery routes", () => {
  const apps: FastifyInstance[] = [];

  async function appFor(deps: AppDeps): Promise<FastifyInstance> {
    const app = await buildApp(deps);
    apps.push(app);
    return app;
  }

  afterEach(async () => {
    await Promise.all(apps.map((app) => app.close()));
    apps.length = 0;
  });

  it("lets an admin provision the workspace org key and list shares", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);

    const provision = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/org-recovery`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload(["admin-1", "admin-2", "admin-3"]),
    });
    expect(provision.statusCode).toBe(200);
    expect(provision.json()).toEqual({ ok: true });
    expect(await deps.store.findWorkspace(workspaceId)).toMatchObject({ recoveryMode: "org-key", orgRecoveryPublicKey: "OPK" });

    const list = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/org-recovery/shares`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      expect.objectContaining({ workspaceId, adminDeviceId: "admin-1", threshold: 3, totalShares: 3 }),
      expect.objectContaining({ workspaceId, adminDeviceId: "admin-2", threshold: 3, totalShares: 3 }),
      expect.objectContaining({ workspaceId, adminDeviceId: "admin-3", threshold: 3, totalShares: 3 }),
    ]);
  });

  it("rejects non-admin provisioning with 403", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const member = await loggedIn(app, "member@test.co", "Member");
    const workspaceId = await createWorkspace(app, owner.token);
    await addMember(app, owner.token, workspaceId, member.userId, "member");

    const provision = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/org-recovery`,
      headers: { authorization: `Bearer ${member.token}` },
      payload: provisionPayload(["admin-1", "admin-2", "admin-3"]),
    });
    expect(provision.statusCode).toBe(403);
  });

  it("returns all org shares sealed to the caller's admin devices", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const admin = await loggedIn(app, "admin@test.co", "Admin");
    const workspaceId = await createWorkspace(app, owner.token);
    await addMember(app, owner.token, workspaceId, admin.userId, "admin");
    const d1 = await deps.store.createDevice({ userId: admin.userId, publicKey: "pk-a1", kind: "desktop", name: "A1" });
    const d2 = await deps.store.createDevice({ userId: admin.userId, publicKey: "pk-a2", kind: "cli", name: "A2" });

    await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/org-recovery`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload([d1.id, d2.id, "admin-3"]),
    });

    const mine = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/org-recovery/shares/me`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    expect(mine.statusCode).toBe(200);
    expect(mine.json().map((share: { adminDeviceId: string }) => share.adminDeviceId).sort()).toEqual([d1.id, d2.id].sort());
  });

  it("clears the org key and all org recovery shares", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/org-recovery`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload(["admin-1", "admin-2", "admin-3"]),
    });

    const clear = await app.inject({
      method: "DELETE",
      url: `/workspaces/${workspaceId}/org-recovery`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(clear.statusCode).toBe(200);
    expect(clear.json()).toEqual({ ok: true });
    const workspace = await deps.store.findWorkspace(workspaceId);
    expect(workspace).toMatchObject({ recoveryMode: "none" });
    expect(workspace?.orgRecoveryPublicKey).toBeUndefined();
    expect(await deps.store.listOrgRecoveryShares(workspaceId)).toEqual([]);
  });

  it("returns 403 across workspaces", async () => {
    const app = await appFor(makeDeps());
    const owner1 = await loggedIn(app, "owner1@test.co", "Owner 1");
    const owner2 = await loggedIn(app, "owner2@test.co", "Owner 2");
    await createWorkspace(app, owner1.token);
    const workspace2 = await createWorkspace(app, owner2.token);
    await app.inject({
      method: "POST",
      url: `/workspaces/${workspace2}/org-recovery`,
      headers: { authorization: `Bearer ${owner2.token}` },
      payload: provisionPayload(["admin-1", "admin-2", "admin-3"]),
    });

    const denied = await app.inject({
      method: "GET",
      url: `/workspaces/${workspace2}/org-recovery/shares`,
      headers: { authorization: `Bearer ${owner1.token}` },
    });
    expect(denied.statusCode).toBe(403);
  });
});
