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

async function addWorkspaceMember(
  app: FastifyInstance,
  token: string,
  workspaceId: string,
  userId: string,
  role: "admin" | "member" | "viewer",
): Promise<void> {
  const add = await app.inject({
    method: "POST",
    url: `/workspaces/${workspaceId}/members`,
    headers: { authorization: `Bearer ${token}` },
    payload: { userId, role },
  });
  expect(add.statusCode).toBe(200);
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
    // A project member must be a workspace member first (issue #102).
    await addWorkspaceMember(app, owner.token, workspaceId, member.userId, "viewer");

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
    // `third` joins the workspace too: since issue #102 a project member must be one already.
    await addWorkspaceMember(app, owner.token, workspaceId, third.userId, "viewer");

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

  // Issue #102. `canManageProject` is satisfied by a *project* admin, so without these guards the
  // project-member routes are a self-sustaining escalation: a project admin mints project owners,
  // demotes the ones already there, and hands project access to users the workspace never admitted.
  // The workspace-member routes refuse all of that twenty lines up the same file.
  describe("project member owner guards (issue #102)", () => {
    it("refuses to create a project member with role owner", async () => {
      const app = await appFor(makeDeps());
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const member = await loggedIn(app, "member@test.co", "Member");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);
      await addWorkspaceMember(app, owner.token, workspaceId, member.userId, "member");

      const add = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { userId: member.userId, role: "owner" },
      });
      expect(add.statusCode).toBe(400);
      expect(add.json()).toEqual({ error: "bad request" });

      const list = await app.inject({
        method: "GET",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(list.json()).toEqual([]);
    });

    it("refuses to promote a project member to owner", async () => {
      const app = await appFor(makeDeps());
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const member = await loggedIn(app, "member@test.co", "Member");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);
      await addWorkspaceMember(app, owner.token, workspaceId, member.userId, "member");
      const add = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { userId: member.userId, role: "member" },
      });
      expect(add.statusCode).toBe(200);

      const patch = await app.inject({
        method: "PATCH",
        url: `/projects/${projectId}/members/${member.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { role: "owner" },
      });
      expect(patch.statusCode).toBe(400);
      expect(patch.json()).toEqual({ error: "bad request" });

      const list = await app.inject({
        method: "GET",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(list.json()).toEqual([expect.objectContaining({ userId: member.userId, role: "member" })]);
    });

    // The three cases below seed the `owner` row through the store rather than the API: once the
    // schema bound is in force there is no request that can write one, and a row predating the
    // bound is exactly what these guards have to survive.
    it("refuses to overwrite an existing project owner via POST", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const target = await loggedIn(app, "target@test.co", "Target");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);
      await addWorkspaceMember(app, owner.token, workspaceId, target.userId, "member");
      await deps.store.upsertProjectMember({ projectId, userId: target.userId, role: "owner" });

      const add = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { userId: target.userId, role: "viewer" },
      });
      expect(add.statusCode).toBe(409);
      expect(add.json()).toEqual({ error: "forbidden" });
      expect(await deps.store.findProjectMember(projectId, target.userId)).toMatchObject({ role: "owner" });
    });

    it("refuses to demote an existing project owner via PATCH", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const target = await loggedIn(app, "target@test.co", "Target");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);
      await addWorkspaceMember(app, owner.token, workspaceId, target.userId, "member");
      await deps.store.upsertProjectMember({ projectId, userId: target.userId, role: "owner" });

      const patch = await app.inject({
        method: "PATCH",
        url: `/projects/${projectId}/members/${target.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { role: "viewer" },
      });
      expect(patch.statusCode).toBe(409);
      expect(patch.json()).toEqual({ error: "forbidden" });
      expect(await deps.store.findProjectMember(projectId, target.userId)).toMatchObject({ role: "owner" });
    });

    it("refuses to remove an existing project owner via DELETE", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const target = await loggedIn(app, "target@test.co", "Target");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);
      await addWorkspaceMember(app, owner.token, workspaceId, target.userId, "member");
      await deps.store.upsertProjectMember({ projectId, userId: target.userId, role: "owner" });

      const remove = await app.inject({
        method: "DELETE",
        url: `/projects/${projectId}/members/${target.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(remove.statusCode).toBe(409);
      expect(remove.json()).toEqual({ error: "forbidden" });
      expect(await deps.store.findProjectMember(projectId, target.userId)).toMatchObject({ role: "owner" });
    });

    it("refuses to add a project member who is not a member of the workspace", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const outsider = await loggedIn(app, "outsider@test.co", "Outsider");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);

      const add = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { userId: outsider.userId, role: "member" },
      });
      expect(add.statusCode).toBe(400);
      expect(add.json()).toEqual({ error: "user not in this workspace" });
      expect(await deps.store.findProjectMember(projectId, outsider.userId)).toBeNull();

      // The outsider cannot see the project either - the escalation's payoff was a principal with
      // project access who never appears in `GET /workspaces/:id/members` or their own `GET /org`.
      const get = await app.inject({
        method: "GET",
        url: `/projects/${projectId}`,
        headers: { authorization: `Bearer ${outsider.token}` },
      });
      expect(get.statusCode).toBe(401);
    });

    it("refuses to patch a project member who is no longer a workspace member", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const stale = await loggedIn(app, "stale@test.co", "Stale");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);
      // A row from before the membership requirement: no request can produce this state now.
      await deps.store.upsertProjectMember({ projectId, userId: stale.userId, role: "member" });

      const patch = await app.inject({
        method: "PATCH",
        url: `/projects/${projectId}/members/${stale.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { role: "admin" },
      });
      expect(patch.statusCode).toBe(400);
      expect(patch.json()).toEqual({ error: "user not in this workspace" });
      expect(await deps.store.findProjectMember(projectId, stale.userId)).toMatchObject({ role: "member" });

      // DELETE stays open, or a legacy row would be unremovable.
      const remove = await app.inject({
        method: "DELETE",
        url: `/projects/${projectId}/members/${stale.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(remove.statusCode).toBe(200);
      expect(await deps.store.findProjectMember(projectId, stale.userId)).toBeNull();
    });

    it("answers 409 rather than 400 when the owner target is also not a workspace member", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const stale = await loggedIn(app, "stale@test.co", "Stale");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);
      await deps.store.upsertProjectMember({ projectId, userId: stale.userId, role: "owner" });

      // The owner refusal is the security-critical one, so it must not be masked by the
      // membership check that happens to also fail here.
      const add = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { userId: stale.userId, role: "viewer" },
      });
      expect(add.statusCode).toBe(409);
      expect(add.json()).toEqual({ error: "forbidden" });
    });

    // The escalation the issue describes is driven by a *project* admin with no workspace
    // authority - `canManageProject` is satisfied by the project row alone. Every other case here
    // drives the routes as the workspace owner, which would not notice a guard wired to the
    // caller's workspace role instead of the target's row.
    it("refuses a project admin with no workspace authority both escalations", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const projectAdmin = await loggedIn(app, "padmin@test.co", "ProjectAdmin");
      const insider = await loggedIn(app, "insider@test.co", "Insider");
      const outsider = await loggedIn(app, "outsider@test.co", "Outsider");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);
      await addWorkspaceMember(app, owner.token, workspaceId, projectAdmin.userId, "viewer");
      await addWorkspaceMember(app, owner.token, workspaceId, insider.userId, "viewer");
      const promote = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { userId: projectAdmin.userId, role: "admin" },
      });
      expect(promote.statusCode).toBe(200);

      const mintOwner = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${projectAdmin.token}` },
        payload: { userId: insider.userId, role: "owner" },
      });
      expect(mintOwner.statusCode).toBe(400);
      expect(await deps.store.findProjectMember(projectId, insider.userId)).toBeNull();

      const grantOutsider = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${projectAdmin.token}` },
        payload: { userId: outsider.userId, role: "member" },
      });
      expect(grantOutsider.statusCode).toBe(400);
      expect(grantOutsider.json()).toEqual({ error: "user not in this workspace" });
      expect(await deps.store.findProjectMember(projectId, outsider.userId)).toBeNull();

      // The grant a project admin *is* allowed to make still works, so the guards above are
      // refusing the escalation rather than the route.
      const allowed = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/members`,
        headers: { authorization: `Bearer ${projectAdmin.token}` },
        payload: { userId: insider.userId, role: "admin" },
      });
      expect(allowed.statusCode).toBe(200);
    });

    it("drops a user's project memberships when they are removed from the workspace", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const member = await loggedIn(app, "member@test.co", "Member");
      const other = await loggedIn(app, "other@test.co", "Other");
      const workspaceId = await createWorkspace(app, owner.token);
      const projectId = await createProject(app, owner.token, workspaceId);
      const otherWorkspaceId = await createWorkspace(app, owner.token, "Other");
      const otherProjectId = await createProject(app, owner.token, otherWorkspaceId, "Other App");
      for (const workspace of [workspaceId, otherWorkspaceId]) {
        await addWorkspaceMember(app, owner.token, workspace, member.userId, "member");
        await addWorkspaceMember(app, owner.token, workspace, other.userId, "member");
      }
      for (const [project, subject] of [[projectId, member], [projectId, other], [otherProjectId, member]] as const) {
        const add = await app.inject({
          method: "POST",
          url: `/projects/${project}/members`,
          headers: { authorization: `Bearer ${owner.token}` },
          payload: { userId: subject.userId, role: "admin" },
        });
        expect(add.statusCode).toBe(200);
      }

      const remove = await app.inject({
        method: "DELETE",
        url: `/workspaces/${workspaceId}/members/${member.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(remove.statusCode).toBe(200);

      // Gone in the workspace they left...
      expect(await deps.store.findProjectMember(projectId, member.userId)).toBeNull();
      // ...and untouched everywhere else.
      expect(await deps.store.findProjectMember(otherProjectId, member.userId)).toMatchObject({ role: "admin" });
      expect(await deps.store.findProjectMember(projectId, other.userId)).toMatchObject({ role: "admin" });
    });
  });

  /**
   * Issue #103. `POST` and `PATCH /workspaces/:id/members` fan a `share` event to every machine in
   * the workspace, which is how the daemon learns a role. `DELETE` emitted only `org
   * member.changed`, so the relay stopped routing the removed user's traffic while the daemon kept
   * the role it was last told — for the lifetime of its process.
   */
  describe("member removal tells the machines (issue #103)", () => {
    const captureShares = (deps: AppDeps) => {
      const events: { event: string; payload: unknown }[] = [];
      deps.shareEvents!.on("share", (payload) => events.push({ event: "share", payload }));
      deps.shareEvents!.on("share.revoked", (payload) => events.push({ event: "share.revoked", payload }));
      return events;
    };

    it("revokes the removed member on every machine in the workspace", async () => {
      const deps = makeDeps({ shareEvents: new EventEmitter() });
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const member = await loggedIn(app, "member@test.co", "Member");
      const workspaceId = await createWorkspace(app, owner.token);
      const machineA = await deps.store.createMachine("pk-a", "a", owner.userId, workspaceId);
      const machineB = await deps.store.createMachine("pk-b", "b", owner.userId, workspaceId);
      await addWorkspaceMember(app, owner.token, workspaceId, member.userId, "member");

      const events = captureShares(deps);
      const remove = await app.inject({
        method: "DELETE",
        url: `/workspaces/${workspaceId}/members/${member.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(remove.statusCode).toBe(200);

      expect(events).toEqual([
        { event: "share.revoked", payload: { machineId: machineA.id, userId: member.userId } },
        { event: "share.revoked", payload: { machineId: machineB.id, userId: member.userId } },
      ]);
    });

    it("re-derives rather than revokes when an explicit share survives the removal", async () => {
      const deps = makeDeps({ shareEvents: new EventEmitter() });
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      // Created through the store rather than `loggedIn` so they have a `publicKey`: the *grant*
      // path is conditional on one (there is nothing to seal a key to without it) while the
      // revocation path is not, which is the difference the first test in this block pins.
      const member = { userId: (await deps.store.createUser("pk-member", "Member")).id };
      const workspaceId = await createWorkspace(app, owner.token);
      const shared = await deps.store.createMachine("pk-s", "shared", owner.userId, workspaceId);
      const plain = await deps.store.createMachine("pk-p", "plain", owner.userId, workspaceId);
      await addWorkspaceMember(app, owner.token, workspaceId, member.userId, "admin");
      await deps.store.upsertShare(shared.id, member.userId, "observer");

      const events = captureShares(deps);
      const remove = await app.inject({
        method: "DELETE",
        url: `/workspaces/${workspaceId}/members/${member.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(remove.statusCode).toBe(200);

      // Leaving the workspace does not take an explicit `Share` with it. A blanket revocation
      // would cut access the sharer granted directly and never withdrew, so the fan-out re-derives
      // the *remaining* role per machine — the same ladder `computeMachineShares` uses.
      expect(events).toEqual([
        {
          event: "share",
          payload: {
            machineId: shared.id, userId: member.userId, role: "observer",
            publicKey: "pk-member", displayName: "Member",
          },
        },
        { event: "share.revoked", payload: { machineId: plain.id, userId: member.userId } },
      ]);
    });

    it("still re-derives relay-side visibility when the machine fan-out fails", async () => {
      const orgEvents = new EventEmitter();
      const deps = makeDeps({ shareEvents: new EventEmitter(), orgEvents });
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const member = await loggedIn(app, "member@test.co", "Member");
      const workspaceId = await createWorkspace(app, owner.token);
      await addWorkspaceMember(app, owner.token, workspaceId, member.userId, "member");

      const orgs: unknown[] = [];
      orgEvents.on("org", (payload) => orgs.push(payload));
      deps.store.listMachinesInWorkspace = async () => { throw new Error("database is down"); };

      // The membership row is already gone by the time the fan-out runs, so an exception there must
      // not also cost the *relay-side* half of the revocation — `member.changed` is what re-derives
      // this user's visibility rooms and stops registry events reaching them. Emitting it first
      // makes the half that needs no machine data unconditional.
      const remove = await app.inject({
        method: "DELETE",
        url: `/workspaces/${workspaceId}/members/${member.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(remove.statusCode).toBe(500);
      expect(await deps.store.findWorkspaceMember(workspaceId, member.userId)).toBeNull();
      expect(orgs).toEqual([{
        event: { type: "org", change: "member.changed", workspaceId },
        userIds: [member.userId],
      }]);
    });

    it("says nothing about a machine the removed member owns", async () => {
      const deps = makeDeps({ shareEvents: new EventEmitter() });
      const app = await appFor(deps);
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const member = await loggedIn(app, "member@test.co", "Member");
      const workspaceId = await createWorkspace(app, owner.token);
      await deps.store.createMachine("pk-own", "theirs", member.userId, workspaceId);
      await addWorkspaceMember(app, owner.token, workspaceId, member.userId, "member");

      const events = captureShares(deps);
      const remove = await app.inject({
        method: "DELETE",
        url: `/workspaces/${workspaceId}/members/${member.userId}`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(remove.statusCode).toBe(200);
      // The daemon holds the owner as a grantee by ownership, not by share; a revocation naming
      // them would lock the enroller out of their own machine.
      expect(events).toEqual([]);
    });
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

  /**
   * The suite tested the role lattice exhaustively in `effective-role.test.ts` and authentication
   * exhaustively here, but almost never the wiring between them: nearly every mutating request in
   * this file is made *as the owner*, so the guard is satisfied and its strictness is unobserved.
   * Weakening `canManage` to `canRead` on `POST /workspaces/:id/members` changed no test's result.
   *
   * Each case below therefore runs the same request three ways — owner (allowed), member and viewer
   * (refused). All three are load-bearing: a `member` refusal pins both `canManage`→`canWrite` and
   * `canManage`→`canRead`, a `viewer` refusal pins only the latter but is the role a share/invite
   * hands out most freely, and the owner control is what distinguishes "the guard holds" from "the
   * route is broken for everyone". These routes answer a uniform 401 rather than 403 — see
   * `sendUnauthorized` — so a caller cannot tell "not yours" from "does not exist"; that is the
   * status asserted.
   */
  describe("manage-guarded workspace routes refuse callers below admin", () => {
    async function tiered(app: FastifyInstance) {
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const member = await loggedIn(app, "member@test.co", "Member");
      const viewer = await loggedIn(app, "viewer@test.co", "Viewer");
      const target = await loggedIn(app, "target@test.co", "Target");
      const outsider = await loggedIn(app, "outsider@test.co", "Outsider");
      const workspaceId = await createWorkspace(app, owner.token);
      for (const [who, role] of [[member, "member"], [viewer, "viewer"], [target, "member"]] as const) {
        const add = await app.inject({
          method: "POST",
          url: `/workspaces/${workspaceId}/members`,
          headers: { authorization: `Bearer ${owner.token}` },
          payload: { userId: who.userId, role },
        });
        expect(add.statusCode).toBe(200);
      }
      return { owner, member, viewer, target, outsider, workspaceId };
    }

    it("POST /workspaces/:id/members", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const { owner, member, viewer, outsider, workspaceId } = await tiered(app);
      const add = (token: string, userId: string, role = "member") => app.inject({
        method: "POST",
        url: `/workspaces/${workspaceId}/members`,
        headers: { authorization: `Bearer ${token}` },
        payload: { userId, role },
      });

      for (const caller of [member, viewer]) {
        expect((await add(caller.token, outsider.userId)).statusCode).toBe(401);
        // ...and the same route is how a non-manager would promote *themselves*, which is the
        // reason the guard is `canManage` and not `canWrite`.
        expect((await add(caller.token, caller.userId, "admin")).statusCode).toBe(401);
      }
      expect(await deps.store.findWorkspaceMember(workspaceId, outsider.userId)).toBeNull();
      expect((await deps.store.findWorkspaceMember(workspaceId, member.userId))?.role).toBe("member");
      expect((await deps.store.findWorkspaceMember(workspaceId, viewer.userId))?.role).toBe("viewer");

      // The control asserts the *effect*, not the status: a route that answered 200 and wrote
      // nothing would satisfy a status-only check while the deny assertions above still passed.
      expect((await add(owner.token, outsider.userId)).statusCode).toBe(200);
      expect((await deps.store.findWorkspaceMember(workspaceId, outsider.userId))?.role).toBe("member");
    });

    it("PATCH /workspaces/:id/members/:userId", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const { owner, member, viewer, target, workspaceId } = await tiered(app);
      const patch = (token: string, userId: string, role = "admin") => app.inject({
        method: "PATCH",
        url: `/workspaces/${workspaceId}/members/${userId}`,
        headers: { authorization: `Bearer ${token}` },
        payload: { role },
      });

      for (const caller of [member, viewer]) {
        expect((await patch(caller.token, target.userId)).statusCode).toBe(401);
        expect((await patch(caller.token, caller.userId)).statusCode).toBe(401);
      }
      expect((await deps.store.findWorkspaceMember(workspaceId, target.userId))?.role).toBe("member");
      expect((await deps.store.findWorkspaceMember(workspaceId, member.userId))?.role).toBe("member");
      expect((await deps.store.findWorkspaceMember(workspaceId, viewer.userId))?.role).toBe("viewer");

      const allowed = await patch(owner.token, target.userId);
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json()).toMatchObject({ userId: target.userId, role: "admin" });
    });

    it("DELETE /workspaces/:id/members/:userId", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const { owner, member, viewer, target, workspaceId } = await tiered(app);
      const remove = (token: string, userId: string) => app.inject({
        method: "DELETE",
        url: `/workspaces/${workspaceId}/members/${userId}`,
        headers: { authorization: `Bearer ${token}` },
      });

      for (const caller of [member, viewer]) {
        expect((await remove(caller.token, target.userId)).statusCode).toBe(401);
      }
      expect(await deps.store.findWorkspaceMember(workspaceId, target.userId)).not.toBeNull();

      expect((await remove(owner.token, target.userId)).statusCode).toBe(200);
      expect(await deps.store.findWorkspaceMember(workspaceId, target.userId)).toBeNull();
    });

    it("PATCH /workspaces/:id", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const { owner, member, viewer, workspaceId } = await tiered(app);
      const rename = (token: string, name: string) => app.inject({
        method: "PATCH",
        url: `/workspaces/${workspaceId}`,
        headers: { authorization: `Bearer ${token}` },
        payload: { name },
      });

      for (const caller of [member, viewer]) {
        expect((await rename(caller.token, "Denied")).statusCode).toBe(401);
      }
      expect((await deps.store.findWorkspace(workspaceId))?.name).toBe("Core");

      expect((await rename(owner.token, "Renamed")).statusCode).toBe(200);
      expect((await deps.store.findWorkspace(workspaceId))?.name).toBe("Renamed");
    });

    it("DELETE /workspaces/:id", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const { owner, member, viewer, workspaceId } = await tiered(app);
      const destroy = (token: string) => app.inject({
        method: "DELETE",
        url: `/workspaces/${workspaceId}`,
        headers: { authorization: `Bearer ${token}` },
      });

      for (const caller of [member, viewer]) {
        expect((await destroy(caller.token)).statusCode).toBe(401);
      }
      expect(await deps.store.findWorkspace(workspaceId)).not.toBeNull();

      expect((await destroy(owner.token)).statusCode).toBe(200);
      expect(await deps.store.findWorkspace(workspaceId)).toBeNull();
    });

    it("POST /workspaces/:id/invites", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const { owner, member, viewer, workspaceId } = await tiered(app);
      const mint = (token: string, role: string) => app.inject({
        method: "POST",
        url: `/workspaces/${workspaceId}/invites`,
        headers: { authorization: `Bearer ${token}` },
        payload: { role },
      });

      for (const caller of [member, viewer]) {
        // An invite is a bearer credential that grants workspace membership at a role the minter
        // picks, so a non-manager minting one is a membership-granting escalation.
        for (const role of ["admin", "viewer"]) {
          const denied = await mint(caller.token, role);
          expect(denied.statusCode).toBe(401);
          // The body carries no `code`: a refusal that still minted the row and merely declined to
          // return it would leave a usable credential behind, and the store exposes no way to
          // enumerate invites, so the response is the only place that can be checked.
          expect(denied.json()).toEqual({ error: "unauthorized" });
        }
      }

      // The control redeems the invite, so a 200 with an unusable code cannot pass for success.
      const minted = await mint(owner.token, "viewer");
      expect(minted.statusCode).toBe(200);
      const redeemer = await loggedIn(app, "redeemer@test.co", "Redeemer");
      const consume = await app.inject({
        method: "POST",
        url: "/invites/workspace/consume",
        headers: { authorization: `Bearer ${redeemer.token}` },
        payload: { code: minted.json().code },
      });
      expect(consume.statusCode).toBe(200);
      expect((await deps.store.findWorkspaceMember(workspaceId, redeemer.userId))?.role).toBe("viewer");
    });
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
