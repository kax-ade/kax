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
    capabilities: new Map(),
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

describe("workspace routes", () => {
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

  it("lists no workspaces for an authenticated user with no memberships", async () => {
    const app = await appFor(makeDeps());
    const { token } = await loggedIn(app, "a@b.co", "A");

    const list = await app.inject({ method: "GET", url: "/workspaces", headers: { authorization: `Bearer ${token}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([]);
  });

  it("creates a workspace and lists it for the owner", async () => {
    const app = await appFor(makeDeps());
    const { token } = await loggedIn(app, "a@b.co", "A");

    const create = await app.inject({
      method: "POST",
      url: "/workspaces",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "Core" },
    });
    expect(create.statusCode).toBe(200);
    expect(create.json()).toMatchObject({ name: "Core", role: "owner" });
    expect(create.json().workspaceId).toEqual(expect.any(String));
    expect(create.json().createdAt).toEqual(expect.any(String));

    const list = await app.inject({ method: "GET", url: "/workspaces", headers: { authorization: `Bearer ${token}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([create.json()]);
  });

  it("adds a member and lets the member see the workspace", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const member = await loggedIn(app, "member@test.co", "Member");
    const create = await app.inject({
      method: "POST",
      url: "/workspaces",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Core" },
    });
    const workspaceId = create.json().workspaceId;

    const add = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: member.userId, role: "member" },
    });
    expect(add.statusCode).toBe(200);
    expect(add.json()).toMatchObject({ userId: member.userId, displayName: "Member", role: "member" });

    const list = await app.inject({ method: "GET", url: "/workspaces", headers: { authorization: `Bearer ${member.token}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      expect.objectContaining({ workspaceId, name: "Core", role: "member" }),
    ]);
  });

  it("rejects non-manager patch uniformly and lets a manager rename", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const member = await loggedIn(app, "member@test.co", "Member");
    const create = await app.inject({
      method: "POST",
      url: "/workspaces",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Core" },
    });
    const workspaceId = create.json().workspaceId;
    await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: member.userId, role: "member" },
    });

    const denied = await app.inject({
      method: "PATCH",
      url: `/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${member.token}` },
      payload: { name: "Denied" },
    });
    expect(denied.statusCode).toBe(401);

    const renamed = await app.inject({
      method: "PATCH",
      url: `/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Renamed" },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ workspaceId, name: "Renamed", role: "owner" });
  });

  it("does not allow removing the workspace owner", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const create = await app.inject({
      method: "POST",
      url: "/workspaces",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Core" },
    });
    const workspaceId = create.json().workspaceId;

    const remove = await app.inject({
      method: "DELETE",
      url: `/workspaces/${workspaceId}/members/${owner.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(remove.statusCode).toBe(409);
  });
});
