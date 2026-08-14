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

async function createProject(app: FastifyInstance, token: string, workspaceId: string, name = "App"): Promise<string> {
  const create = await app.inject({
    method: "POST",
    url: `/workspaces/${workspaceId}/projects`,
    headers: { authorization: `Bearer ${token}` },
    payload: { name },
  });
  expect(create.statusCode).toBe(200);
  return create.json().projectId;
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

  it("creates, lists, gets, and deletes workspace projects", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);

    const empty = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/projects`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual([]);

    const create = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/projects`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "App" },
    });
    expect(create.statusCode).toBe(200);
    expect(create.json()).toMatchObject({ workspaceId, name: "App" });
    expect(create.json().projectId).toEqual(expect.any(String));
    expect(create.json().createdAt).toEqual(expect.any(String));
    const projectId = create.json().projectId;

    const list = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/projects`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([create.json()]);

    const get = await app.inject({
      method: "GET",
      url: `/projects/${projectId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual(create.json());

    const del = await app.inject({
      method: "DELETE",
      url: `/projects/${projectId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ ok: true });

    const after = await app.inject({
      method: "GET",
      url: `/projects/${projectId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(after.statusCode).toBe(401);
  });

  it("creates, lists, updates, and removes project members", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const member = await loggedIn(app, "member@test.co", "Member");
    const workspaceId = await createWorkspace(app, owner.token);
    const projectId = await createProject(app, owner.token, workspaceId);

    const add = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: member.userId, role: "member" },
    });
    expect(add.statusCode).toBe(200);
    expect(add.json()).toMatchObject({ userId: member.userId, displayName: "Member", role: "member" });
    expect(add.json().createdAt).toEqual(expect.any(String));

    const list = await app.inject({
      method: "GET",
      url: `/projects/${projectId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([add.json()]);

    const patch = await app.inject({
      method: "PATCH",
      url: `/projects/${projectId}/members/${member.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { role: "admin" },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json()).toMatchObject({ userId: member.userId, role: "admin" });

    const remove = await app.inject({
      method: "DELETE",
      url: `/projects/${projectId}/members/${member.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(remove.statusCode).toBe(200);
    expect(remove.json()).toEqual({ ok: true });

    const after = await app.inject({
      method: "GET",
      url: `/projects/${projectId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual([]);
  });

  it("lets project admin override workspace viewer for project member management", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const viewer = await loggedIn(app, "viewer@test.co", "Viewer");
    const third = await loggedIn(app, "third@test.co", "Third");
    const workspaceId = await createWorkspace(app, owner.token);
    const projectId = await createProject(app, owner.token, workspaceId);

    const workspaceMember = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: viewer.userId, role: "viewer" },
    });
    expect(workspaceMember.statusCode).toBe(200);

    const denied = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/projects`,
      headers: { authorization: `Bearer ${viewer.token}` },
      payload: { name: "Denied" },
    });
    expect(denied.statusCode).toBe(401);

    const projectMember = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: viewer.userId, role: "admin" },
    });
    expect(projectMember.statusCode).toBe(200);

    const allowed = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/members`,
      headers: { authorization: `Bearer ${viewer.token}` },
      payload: { userId: third.userId, role: "member" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ userId: third.userId, role: "member" });
  });

  it("creates and consumes workspace invites once and rejects expired invites", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const invited = await loggedIn(app, "invited@test.co", "Invited");
    const workspaceId = await createWorkspace(app, owner.token);

    const create = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/invites`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { role: "viewer" },
    });
    expect(create.statusCode).toBe(200);
    expect(create.json()).toMatchObject({ workspaceId, role: "viewer" });
    expect(create.json().code).toEqual(expect.any(String));
    expect(create.json().expiresAt).toEqual(expect.any(String));

    const consume = await app.inject({
      method: "POST",
      url: "/invites/workspace/consume",
      headers: { authorization: `Bearer ${invited.token}` },
      payload: { code: create.json().code },
    });
    expect(consume.statusCode).toBe(200);
    expect(consume.json()).toMatchObject({ workspaceId, name: "Core", role: "viewer" });

    const members = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(members.statusCode).toBe(200);
    expect(members.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: invited.userId, displayName: "Invited", role: "viewer" }),
    ]));

    const replay = await app.inject({
      method: "POST",
      url: "/invites/workspace/consume",
      headers: { authorization: `Bearer ${invited.token}` },
      payload: { code: create.json().code },
    });
    expect(replay.statusCode).toBe(400);
    expect(replay.json()).toEqual({ error: "invalid invite" });

    deps.inviteTtlMs = -1;
    const expired = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/invites`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { role: "member" },
    });
    expect(expired.statusCode).toBe(200);

    const expiredConsume = await app.inject({
      method: "POST",
      url: "/invites/workspace/consume",
      headers: { authorization: `Bearer ${invited.token}` },
      payload: { code: expired.json().code },
    });
    expect(expiredConsume.statusCode).toBe(400);
    expect(expiredConsume.json()).toEqual({ error: "invalid invite" });
  });

  it("refuses to mint an owner-roled workspace invite", async () => {
    // The same bound `POST /workspaces/:id/auth-keys` got in #50, for the same reason: this route
    // is reachable with any workspace *admin's* token, and consuming an invite is unauthenticated
    // as to who minted it — so without this an admin mints `role: "owner"` and consumes it
    // themselves, which is a two-request promotion to owner.
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);

    const escalate = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/invites`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { role: "owner" },
    });
    expect(escalate.statusCode).toBe(400);
  });

  it("refuses to consume an owner-roled invite that predates the mint-time bound", async () => {
    // The mint-time refusal above only covers rows written after it landed. A row carrying `owner`
    // — minted before that check, or written straight into the database — reaches redemption
    // otherwise, and `consumeWorkspaceInvite` would have inserted an owner membership from it. The
    // refusal is also *before* the invite is marked used: burning a credential that can never be
    // redeemed tells the holder nothing and destroys the evidence.
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const attacker = await loggedIn(app, "attacker@test.co", "Attacker");
    const workspaceId = await createWorkspace(app, owner.token);

    const invite = await deps.store.createWorkspaceInvite({
      workspaceId,
      role: "owner",
      createdByUserId: owner.userId,
      expiresAt: Date.now() + 60_000,
    });

    const consume = await app.inject({
      method: "POST",
      url: "/invites/workspace/consume",
      headers: { authorization: `Bearer ${attacker.token}` },
      payload: { code: invite.code },
    });
    expect(consume.statusCode).toBe(400);
    expect(consume.json()).toEqual({ error: "invalid invite" });
    expect(await deps.store.findWorkspaceMember(workspaceId, attacker.userId)).toBeNull();
  });

  it("does not rewrite an existing role when an invite is consumed", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const admin = await loggedIn(app, "admin@test.co", "Admin");

    const promote = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: admin.userId, role: "admin" },
    });
    expect(promote.statusCode).toBe(200);

    // An admin can mint a `viewer` invite; handing it to someone senior and having them click it
    // must not be a way to demote them.
    const invite = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/invites`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { role: "viewer" },
    });
    expect(invite.statusCode).toBe(200);

    const consume = await app.inject({
      method: "POST",
      url: "/invites/workspace/consume",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { code: invite.json().code },
    });
    expect(consume.statusCode).toBe(200);

    const members = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(members.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: owner.userId, role: "owner" }),
    ]));
  });
});
