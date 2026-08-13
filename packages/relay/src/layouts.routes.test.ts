import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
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
    url: `/workspaces`,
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

function layoutUrl(workspaceId: string, projectId: string): string {
  return `/workspaces/${workspaceId}/projects/${projectId}/layout`;
}

async function putLayout(app: FastifyInstance, token: string, workspaceId: string, projectId: string, payload: unknown) {
  return await app.inject({
    method: "PUT",
    url: layoutUrl(workspaceId, projectId),
    headers: { authorization: `Bearer ${token}` },
    payload: payload as object,
  });
}

async function getLayout(app: FastifyInstance, token: string, workspaceId: string, projectId: string) {
  return await app.inject({
    method: "GET",
    url: layoutUrl(workspaceId, projectId),
    headers: { authorization: `Bearer ${token}` },
  });
}

describe("layout blob routes", () => {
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

  it("PUT then GET round-trips for a member; userId comes from the JWT", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const alice = await loggedIn(app, "alice@test.co", "Alice");
    const workspaceId = await createWorkspace(app, alice.token);
    const projectId = await createProject(app, alice.token, workspaceId);

    const put = await putLayout(app, alice.token, workspaceId, projectId, {
      ciphertext: "blob", baseUpdatedAt: null,
    });
    expect(put.statusCode).toBe(200);
    const { updatedAt } = put.json();
    expect(updatedAt).toEqual(expect.any(String));

    const get = await getLayout(app, alice.token, workspaceId, projectId);
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({ ciphertext: "blob", updatedAt });

    // The row is keyed by the JWT principal, not anything client-supplied.
    expect(await deps.store.findLayoutBlob(alice.userId, workspaceId, projectId)).toMatchObject({ ciphertext: "blob" });
  });

  it("another member GETs 404 for alice's blob (per-user isolation)", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const alice = await loggedIn(app, "alice@test.co", "Alice");
    const bob = await loggedIn(app, "bob@test.co", "Bob");
    const workspaceId = await createWorkspace(app, alice.token);
    await addWorkspaceMember(app, alice.token, workspaceId, bob.userId);
    const projectId = await createProject(app, alice.token, workspaceId);

    await putLayout(app, alice.token, workspaceId, projectId, { ciphertext: "blob", baseUpdatedAt: null });
    expect((await getLayout(app, bob.token, workspaceId, projectId)).statusCode).toBe(404);
  });

  it("non-members are refused; a project outside the workspace is refused (pid in wid, Codex F6)", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const alice = await loggedIn(app, "alice@test.co", "Alice");
    const stranger = await loggedIn(app, "stranger@test.co", "Stranger");
    const workspaceId = await createWorkspace(app, alice.token, "Core");
    const otherWorkspaceId = await createWorkspace(app, alice.token, "Other");
    const projectId = await createProject(app, alice.token, workspaceId);
    const foreignProjectId = await createProject(app, alice.token, otherWorkspaceId, "Foreign");

    expect((await getLayout(app, stranger.token, workspaceId, projectId)).statusCode).toBe(401);
    // foreignProjectId belongs to otherWorkspaceId, requested under workspaceId:
    expect((await putLayout(app, alice.token, workspaceId, foreignProjectId, {
      ciphertext: "x", baseUpdatedAt: null,
    })).statusCode).toBe(404);
  });

  it("stale base -> 409 with the current updatedAt; creating over an existing row conflicts too", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const alice = await loggedIn(app, "alice@test.co", "Alice");
    const workspaceId = await createWorkspace(app, alice.token);
    const projectId = await createProject(app, alice.token, workspaceId);

    const first = (await putLayout(app, alice.token, workspaceId, projectId, {
      ciphertext: "v1", baseUpdatedAt: null,
    })).json();
    const second = await putLayout(app, alice.token, workspaceId, projectId, {
      ciphertext: "v2", baseUpdatedAt: first.updatedAt,
    });
    expect(second.statusCode).toBe(200);

    const conflict = await putLayout(app, alice.token, workspaceId, projectId, {
      ciphertext: "v3", baseUpdatedAt: first.updatedAt,
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().updatedAt).toBe(second.json().updatedAt);

    // Load-bearing for client safety: a null base over an existing row must
    // conflict, never silently overwrite (the in-flight-race analysis rests on it).
    const createOverExisting = await putLayout(app, alice.token, workspaceId, projectId, {
      ciphertext: "v4", baseUpdatedAt: null,
    });
    expect(createOverExisting.statusCode).toBe(409);
    expect(createOverExisting.json().updatedAt).toBe(second.json().updatedAt);
  });

  it("oversize and over-quota are 413", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const alice = await loggedIn(app, "alice@test.co", "Alice");
    const workspaceId = await createWorkspace(app, alice.token);
    const projectId = await createProject(app, alice.token, workspaceId);

    expect((await putLayout(app, alice.token, workspaceId, projectId, {
      ciphertext: "x".repeat(64 * 1024 + 1), baseUpdatedAt: null,
    })).statusCode).toBe(413);

    // Fill the 1 MiB per-user quota with sixteen full-size blobs on other
    // projects, then the seventeenth write must be refused.
    for (let i = 0; i < 16; i += 1) {
      const otherProjectId = await createProject(app, alice.token, workspaceId, `Filler ${i}`);
      const fill = await putLayout(app, alice.token, workspaceId, otherProjectId, {
        ciphertext: "y".repeat(64 * 1024), baseUpdatedAt: null,
      });
      expect(fill.statusCode).toBe(200);
    }
    expect((await putLayout(app, alice.token, workspaceId, projectId, {
      ciphertext: "z", baseUpdatedAt: null,
    })).statusCode).toBe(413);
  });
});
