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

async function loggedIn(app: FastifyInstance, email: string, displayName: string): Promise<{ token: string; userId: string }> {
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

async function createWorkspace(app: FastifyInstance, token: string, name = "Core"): Promise<string> {
  const create = await app.inject({
    method: "POST",
    url: "/workspaces",
    headers: { authorization: `Bearer ${token}` },
    payload: { name },
  });
  expect(create.statusCode).toBe(200);
  return create.json().workspaceId;
}

async function createAuthKey(
  app: FastifyInstance,
  token: string,
  workspaceId: string,
  payload: { name?: string; role?: string; maxUses?: number; ttlSeconds?: number } = {},
): Promise<{ authKey: string; info: { id: string; workspaceId: string; role: string } }> {
  const create = await app.inject({
    method: "POST",
    url: `/workspaces/${workspaceId}/auth-keys`,
    headers: { authorization: `Bearer ${token}` },
    payload: { name: "Machine setup", ...payload },
  });
  expect(create.statusCode).toBe(200);
  return create.json();
}

describe("auth-key routes", () => {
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

  it("lets a manager create an auth key and returns the raw token only once", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);

    const create = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Laptop setup", role: "member", maxUses: 1, ttlSeconds: 900 },
    });
    expect(create.statusCode).toBe(200);
    expect(create.json().authKey).toEqual(expect.any(String));
    expect(create.json().info).toMatchObject({
      workspaceId,
      role: "member",
      name: "Laptop setup",
      maxUses: 1,
      uses: 0,
      createdByUserId: owner.userId,
      revokedAt: null,
    });
    expect(create.json().info.id).toEqual(expect.any(String));
    expect(create.json().info.expiresAt).toEqual(expect.any(String));
    expect(create.json().info.createdAt).toEqual(expect.any(String));
    expect(create.json().info).not.toHaveProperty("tokenHash");
    expect(JSON.stringify(create.json().info)).not.toContain(create.json().authKey);
  });

  it("rejects non-manager auth-key creation", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const viewer = await loggedIn(app, "viewer@test.co", "Viewer");
    const workspaceId = await createWorkspace(app, owner.token);
    const addViewer = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: viewer.userId, role: "viewer" },
    });
    expect(addViewer.statusCode).toBe(200);

    const denied = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${viewer.token}` },
      payload: { name: "Denied", role: "member", maxUses: 1 },
    });
    expect(denied.statusCode).toBe(401);
  });

  it("lists created auth keys without exposing raw tokens", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const create = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Laptop setup", role: "member", maxUses: 1 },
    });
    expect(create.statusCode).toBe(200);

    const list = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([create.json().info]);
    expect(list.json()[0]).not.toHaveProperty("tokenHash");
    expect(JSON.stringify(list.json())).not.toContain(create.json().authKey);
  });

  it("revokes auth keys and shows revokedAt in later listings", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const create = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Laptop setup", role: "member", maxUses: 1 },
    });
    expect(create.statusCode).toBe(200);

    const revoke = await app.inject({
      method: "DELETE",
      url: `/workspaces/${workspaceId}/auth-keys/${create.json().info.id}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json()).toEqual({ ok: true });

    const list = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      expect.objectContaining({ id: create.json().info.id, revokedAt: expect.any(String) }),
    ]);
  });

  it("does not list auth keys from another workspace", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token, "Core");
    const otherWorkspaceId = await createWorkspace(app, owner.token, "Other");

    const first = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Core key", role: "member", maxUses: 1 },
    });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({
      method: "POST",
      url: `/workspaces/${otherWorkspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Other key", role: "member", maxUses: 1 },
    });
    expect(second.statusCode).toBe(200);

    const list = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().map((key: { name: string }) => key.name)).toEqual(["Core key"]);
  });

  it("enrolls a machine with an auth key and lists it in the registry", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const key = await createAuthKey(app, owner.token, workspaceId, { role: "member" });

    const enroll = await app.inject({
      method: "POST",
      url: "/enroll/machine",
      payload: { authKey: key.authKey, publicKey: "machine-pk-1", name: "dev-box" },
    });
    expect(enroll.statusCode).toBe(200);
    expect(enroll.json()).toMatchObject({ workspaceId, role: "member" });
    expect(enroll.json().machineId).toEqual(expect.any(String));

    const list = await app.inject({
      method: "GET",
      url: "/machines",
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      {
        machineId: enroll.json().machineId,
        name: "dev-box",
        online: false,
        lastSeenAt: expect.any(String),
        capabilities: [],
      },
    ]);
  });

  it("rejects a second enroll with a single-use auth key", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const key = await createAuthKey(app, owner.token, workspaceId);

    const first = await app.inject({
      method: "POST",
      url: "/enroll/machine",
      payload: { authKey: key.authKey, publicKey: "machine-pk-1", name: "dev-box-1" },
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: "POST",
      url: "/enroll/machine",
      payload: { authKey: key.authKey, publicKey: "machine-pk-2", name: "dev-box-2" },
    });
    expect(second.statusCode).toBe(400);
    expect(second.json()).toEqual({ error: "invalid auth key" });
  });

  it("rejects enroll with a revoked auth key", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const key = await createAuthKey(app, owner.token, workspaceId);
    const revoke = await app.inject({
      method: "DELETE",
      url: `/workspaces/${workspaceId}/auth-keys/${key.info.id}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(revoke.statusCode).toBe(200);

    const enroll = await app.inject({
      method: "POST",
      url: "/enroll/machine",
      payload: { authKey: key.authKey, publicKey: "machine-pk-1", name: "dev-box" },
    });
    expect(enroll.statusCode).toBe(400);
    expect(enroll.json()).toEqual({ error: "invalid auth key" });
  });

  it("rejects enroll with an expired auth key", async () => {
    const deps = makeDeps({ inviteTtlMs: -1 });
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const key = await createAuthKey(app, owner.token, workspaceId);

    const enroll = await app.inject({
      method: "POST",
      url: "/enroll/machine",
      payload: { authKey: key.authKey, publicKey: "machine-pk-1", name: "dev-box" },
    });
    expect(enroll.statusCode).toBe(400);
    expect(enroll.json()).toEqual({ error: "invalid auth key" });
  });

  it("allows unlimited auth-key enrollments when maxUses is zero", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const key = await createAuthKey(app, owner.token, workspaceId, { maxUses: 0 });

    for (let i = 1; i <= 3; i += 1) {
      const enroll = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        payload: { authKey: key.authKey, publicKey: `machine-pk-${i}`, name: `dev-box-${i}` },
      });
      expect(enroll.statusCode).toBe(200);
      expect(enroll.json()).toMatchObject({ workspaceId, role: "member" });
    }
  });
});
