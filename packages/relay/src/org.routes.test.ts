import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, type AppDeps } from "./app.js";
import { RelayAuth } from "./auth.js";
import { ConsoleEmailTransport } from "./email.js";
import { InMemoryRelayStore } from "./store.js";

function makeDeps(overrides: Partial<AppDeps> = {}): AppDeps & { store: InMemoryRelayStore; orgEvents: EventEmitter } {
  const store = new InMemoryRelayStore();
  const orgEvents = new EventEmitter();
  return {
    auth: new RelayAuth(new TextEncoder().encode("a".repeat(32))),
    shareEvents: new EventEmitter(),
    orgEvents,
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

async function addWorkspaceMember(app: FastifyInstance, token: string, workspaceId: string, userId: string): Promise<void> {
  const add = await app.inject({
    method: "POST",
    url: `/workspaces/${workspaceId}/members`,
    headers: { authorization: `Bearer ${token}` },
    payload: { userId, role: "member" },
  });
  expect(add.statusCode).toBe(200);
}

describe("org routes", () => {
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

  it("returns the org tree with workspace projects and checkouts", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const projectId = await createProject(app, owner.token, workspaceId);
    const machine = await deps.store.createMachine("pk-org-machine-1", "dev-box", owner.userId, workspaceId);
    const checkout = await deps.store.createCheckout({
      projectId,
      machineId: machine.id,
      path: "/repo/app",
      daemonProjectId: "daemon-project-1",
    });

    const org = await app.inject({
      method: "GET",
      url: "/org",
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(org.statusCode).toBe(200);
    expect(org.json()).toEqual({
      workspaces: [{
        workspaceId,
        name: "Core",
        role: "owner",
        createdAt: expect.any(String),
        projects: [{
          projectId,
          workspaceId,
          name: "App",
          createdAt: expect.any(String),
          checkouts: [{
            checkoutId: checkout.id,
            projectId,
            machineId: machine.id,
            path: "/repo/app",
            daemonProjectId: "daemon-project-1",
            createdAt: expect.any(String),
          }],
        }],
      }],
    });
  });

  it("rejects checkout creation for a machine in another workspace", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token, "Core");
    const otherWorkspaceId = await createWorkspace(app, owner.token, "Other");
    const projectId = await createProject(app, owner.token, workspaceId);
    const machine = await deps.store.createMachine("pk-org-machine-2", "other-box", owner.userId, otherWorkspaceId);

    const create = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/checkouts`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { machineId: machine.id, path: "/repo/app" },
    });
    expect(create.statusCode).toBe(400);
    expect(create.json()).toEqual({ error: "machine not in this workspace" });
  });

  /**
   * Issue #104 item 5 / authorization matrix §C-5. Creating a checkout takes project `canWrite`
   * **and** `canRead` on the machine **and** workspace containment; deleting one takes project
   * `canWrite` alone. So the same caller can be refused the creation and allowed the deletion.
   *
   * The asymmetry is deliberate: a checkout is the project's bookkeeping about where its code
   * sits, so removing a stale row is a project act, while pointing the project at a host is a claim
   * about that host. Pinned rather than merely commented, because it is exactly the asymmetry a
   * rewrite tidies up in whichever direction it notices first. Both dropped checks get a case,
   * since a `DELETE` that grew only one of them back would otherwise pass.
   */
  it("deletes a checkout whose machine is no longer in the project's workspace", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);
    const elsewhere = await createWorkspace(app, owner.token, "Elsewhere");
    const projectId = await createProject(app, owner.token, workspaceId);
    const machine = await deps.store.createMachine("pk-org-moved", "dev-box", owner.userId, workspaceId);
    const checkout = await deps.store.createCheckout({ projectId, machineId: machine.id, path: "/repo/app" });
    // The machine moves. The row is now unrecreatable — creation demands containment — and this is
    // the ordinary way a checkout goes stale, so the project must still be able to drop it.
    await deps.store.setMachineWorkspace(machine.id, elsewhere);

    const recreate = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/checkouts`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { machineId: machine.id, path: "/repo/app" },
    });
    expect(recreate.statusCode).toBe(400);
    expect(recreate.json()).toEqual({ error: "machine not in this workspace" });

    const del = await app.inject({
      method: "DELETE",
      url: `/checkouts/${checkout.id}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(del.statusCode).toBe(200);
    expect(await deps.store.findCheckout(checkout.id)).toBeNull();
  });

  /**
   * The other dropped check, `canRead` on the machine. The caller is a project-member row with no
   * workspace membership behind it: `effectiveRole({projectId})` answers from the project row and
   * grants `canWrite`, while `effectiveRole({machineId})` finds no share, no ownership, and then no
   * membership in the workspace the machine injects — so `canRead` is false.
   *
   * **A legacy fixture, not a state today's routes can reach.** `POST /projects/:id/members`
   * refuses to create such a row since issue #102, and `DELETE /workspaces/:id/members/:userId`
   * cascades into project memberships rather than orphaning them (pinned in
   * `workspaces.routes.test.ts`), so it can only be inherited from before that fix or written
   * directly — which the store still permits. It is used here because it is the smallest caller
   * that isolates the machine-read check; the behaviour under test is the route's, not the row's.
   */
  it("lets a project writer delete a checkout on a machine they may not create one on", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const outsider = await loggedIn(app, "outsider@test.co", "Outsider");
    const workspaceId = await createWorkspace(app, owner.token);
    const projectId = await createProject(app, owner.token, workspaceId);
    const machine = await deps.store.createMachine("pk-org-asym", "dev-box", owner.userId, workspaceId);
    await deps.store.upsertProjectMember({ projectId, userId: outsider.userId, role: "member" });

    const create = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/checkouts`,
      headers: { authorization: `Bearer ${outsider.token}` },
      payload: { machineId: machine.id, path: "/repo/app" },
    });
    expect(create.statusCode).toBe(401); // creation asks about the machine...

    const checkout = await deps.store.createCheckout({ projectId, machineId: machine.id, path: "/repo/other" });
    const del = await app.inject({
      method: "DELETE",
      url: `/checkouts/${checkout.id}`,
      headers: { authorization: `Bearer ${outsider.token}` },
    });
    expect(del.statusCode).toBe(200); // ...and deletion does not ask at all.
    expect(await deps.store.findCheckout(checkout.id)).toBeNull();
  });

  it("creates a checkout and emits checkout.created to all workspace members", async () => {
    const deps = makeDeps();
    const listener = vi.fn();
    deps.orgEvents.on("org", listener);
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const member = await loggedIn(app, "member@test.co", "Member");
    const workspaceId = await createWorkspace(app, owner.token);
    await addWorkspaceMember(app, owner.token, workspaceId, member.userId);
    const projectId = await createProject(app, owner.token, workspaceId);
    const machine = await deps.store.createMachine("pk-org-machine-3", "dev-box", owner.userId, workspaceId);
    listener.mockClear();

    const create = await app.inject({
      method: "POST",
      url: `/projects/${projectId}/checkouts`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { machineId: machine.id, path: "/repo/app", daemonProjectId: "daemon-project-3" },
    });
    expect(create.statusCode).toBe(200);
    expect(create.json()).toMatchObject({
      projectId,
      machineId: machine.id,
      path: "/repo/app",
      daemonProjectId: "daemon-project-3",
    });
    const checkoutId = create.json().checkoutId;
    expect(listener).toHaveBeenCalledWith({
      event: { type: "org", change: "checkout.created", workspaceId, projectId, checkoutId },
      userIds: expect.arrayContaining([owner.userId, member.userId]),
    });
    expect(listener.mock.calls[0]![0].userIds).toHaveLength(2);
  });

  it("deletes a checkout and emits checkout.removed", async () => {
    const deps = makeDeps();
    const listener = vi.fn();
    deps.orgEvents.on("org", listener);
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const member = await loggedIn(app, "member@test.co", "Member");
    const workspaceId = await createWorkspace(app, owner.token);
    await addWorkspaceMember(app, owner.token, workspaceId, member.userId);
    const projectId = await createProject(app, owner.token, workspaceId);
    const machine = await deps.store.createMachine("pk-org-machine-4", "dev-box", owner.userId, workspaceId);
    const checkout = await deps.store.createCheckout({ projectId, machineId: machine.id, path: "/repo/app" });
    listener.mockClear();

    const del = await app.inject({
      method: "DELETE",
      url: `/checkouts/${checkout.id}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ ok: true });
    expect(await deps.store.findCheckout(checkout.id)).toBeNull();
    expect(listener).toHaveBeenCalledWith({
      event: { type: "org", change: "checkout.removed", workspaceId, projectId, checkoutId: checkout.id },
      userIds: expect.arrayContaining([owner.userId, member.userId]),
    });
    expect(listener.mock.calls[0]![0].userIds).toHaveLength(2);
  });
});
