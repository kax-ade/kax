import { EventEmitter } from "node:events";
import { AUTH_KEY_MAX_TTL_SECONDS } from "@cadre/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type AppDeps } from "./app.js";
import { generateAuthKey } from "./auth-key-token.js";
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

  /**
   * `rejects non-manager auth-key creation` above uses a *viewer*, which pins `canManage`→`canRead`
   * but not `canManage`→`canWrite`: a `member` is the tightest refusal, and `GET`/`DELETE` on the
   * auth-key collection had no non-manager caller at all. An auth key is a bearer secret that
   * enrolls a machine into the workspace at a role the minter picks, so listing them (names,
   * lifetimes, remaining uses) and revoking them are manage-tier operations too — revocation in
   * particular is a denial-of-service on every machine still enrolling with that key.
   *
   * Uniform 401, not 403, per `sendUnauthorized`.
   */
  describe("manage-guarded auth-key routes refuse callers below admin", () => {
    async function tiered(app: FastifyInstance) {
      const owner = await loggedIn(app, "owner@test.co", "Owner");
      const member = await loggedIn(app, "member@test.co", "Member");
      const viewer = await loggedIn(app, "viewer@test.co", "Viewer");
      const workspaceId = await createWorkspace(app, owner.token);
      for (const [who, role] of [[member, "member"], [viewer, "viewer"]] as const) {
        const add = await app.inject({
          method: "POST",
          url: `/workspaces/${workspaceId}/members`,
          headers: { authorization: `Bearer ${owner.token}` },
          payload: { userId: who.userId, role },
        });
        expect(add.statusCode).toBe(200);
      }
      return { owner, member, viewer, workspaceId };
    }

    it("POST /workspaces/:id/auth-keys", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const { owner, member, viewer, workspaceId } = await tiered(app);
      const mint = (token: string, role: string) => app.inject({
        method: "POST",
        url: `/workspaces/${workspaceId}/auth-keys`,
        headers: { authorization: `Bearer ${token}` },
        payload: { name: "Denied", role, maxUses: 1 },
      });

      for (const caller of [member, viewer]) {
        expect((await mint(caller.token, "admin")).statusCode).toBe(401);
        expect((await mint(caller.token, "member")).statusCode).toBe(401);
      }
      expect(await deps.store.listAuthKeys(workspaceId)).toEqual([]);

      // The control enrolls with the key it got back, so a 200 carrying an inert token cannot pass
      // for success while the deny assertions above stay green.
      const minted = await mint(owner.token, "member");
      expect(minted.statusCode).toBe(200);
      const enroll = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        payload: { authKey: minted.json().authKey, publicKey: "machine-pk-1", name: "dev-box" },
      });
      expect(enroll.statusCode).toBe(200);
      expect(enroll.json()).toMatchObject({ workspaceId, role: "member" });
    });

    it("GET /workspaces/:id/auth-keys", async () => {
      const app = await appFor(makeDeps());
      const { owner, member, viewer, workspaceId } = await tiered(app);
      await createAuthKey(app, owner.token, workspaceId, { role: "member", maxUses: 1 });

      for (const caller of [member, viewer]) {
        const denied = await app.inject({
          method: "GET",
          url: `/workspaces/${workspaceId}/auth-keys`,
          headers: { authorization: `Bearer ${caller.token}` },
        });
        expect(denied.statusCode).toBe(401);
        expect(denied.json()).toEqual({ error: "unauthorized" });
      }

      const allowed = await app.inject({
        method: "GET",
        url: `/workspaces/${workspaceId}/auth-keys`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json()).toHaveLength(1);
    });

    it("DELETE /workspaces/:id/auth-keys/:keyId", async () => {
      const deps = makeDeps();
      const app = await appFor(deps);
      const { owner, member, viewer, workspaceId } = await tiered(app);
      const key = await createAuthKey(app, owner.token, workspaceId, { role: "member", maxUses: 0 });
      const revoke = (token: string) => app.inject({
        method: "DELETE",
        url: `/workspaces/${workspaceId}/auth-keys/${key.info.id}`,
        headers: { authorization: `Bearer ${token}` },
      });

      for (const caller of [member, viewer]) {
        expect((await revoke(caller.token)).statusCode).toBe(401);
      }
      expect((await deps.store.listAuthKeys(workspaceId))[0]?.revokedAt).toBeUndefined();
      // The key still works, which is the property the refusal protects.
      const enroll = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        payload: { authKey: key.authKey, publicKey: "machine-pk-1", name: "dev-box" },
      });
      expect(enroll.statusCode).toBe(200);

      expect((await revoke(owner.token)).statusCode).toBe(200);
      expect((await deps.store.listAuthKeys(workspaceId))[0]?.revokedAt).toEqual(expect.any(Number));
    });
  });

  it("refuses an auth key that would carry workspace ownership", async () => {
    // The CLI refuses `--role owner` too, but a client-side refusal is not a boundary: this route
    // is reachable with any workspace admin's bearer token, and the role is what a machine enrols
    // at. A workspace has one owner, and a bearer token pasted into chat must not be able to claim
    // it.
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);

    const escalate = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Escalate", role: "owner", maxUses: 1 },
    });
    expect(escalate.statusCode).toBe(400);

    const admin = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Admin key", role: "admin", maxUses: 1 },
    });
    expect(admin.statusCode).toBe(200);
  });

  it("refuses an auth key whose requested lifetime exceeds the cap", async () => {
    const app = await appFor(makeDeps());
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);

    const create = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
      // A literal, not `AUTH_KEY_MAX_TTL_SECONDS + 1`: with no constant exported that arithmetic is
      // `NaN`, which zod rejects for unrelated reasons and would make this pass without a cap.
      payload: { name: "Forever", role: "member", maxUses: 1, ttlSeconds: 31_536_000 },
    });
    expect(create.statusCode).toBe(400);
  });

  it("clamps a misconfigured relay-wide invite TTL down to the cap", async () => {
    // `INVITE_TTL_MS` is operator config, so it is the one path that can hand out a decade-long
    // bearer secret without any caller asking for one. The cap has to bind the default too.
    const app = await appFor(makeDeps({ inviteTtlMs: 365 * 24 * 60 * 60 * 1000 }));
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const workspaceId = await createWorkspace(app, owner.token);

    const before = Date.now();
    const create = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: "Default ttl" },
    });
    const after = Date.now();
    expect(create.statusCode).toBe(200);
    // The route reads its own `Date.now()` somewhere between these two samples, so the exact
    // invariant is `before + cap <= expiresAt <= after + cap`. Asserting against `before` alone made
    // this fail whenever a millisecond ticked over during the request - which it does, occasionally.
    const cap = 30 * 24 * 60 * 60 * 1000;
    const expiresAt = Date.parse(create.json().info.expiresAt);
    expect(expiresAt).toBeGreaterThanOrEqual(before + cap);
    expect(expiresAt).toBeLessThanOrEqual(after + cap);
    expect(AUTH_KEY_MAX_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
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

  /**
   * Issue #51. Enrolling a teammate's machine used to put the machine in the workspace and nobody
   * else: the admin saw `bob-laptop`, Bob signed in and `cadre ps` returned `[]`. These cover the
   * whole onboarding path and the ways redemption must *not* be usable to change a role.
   */
  describe("redeeming an enrollment key as a signed-in teammate (#51)", () => {
    it("makes the redeemer a workspace member and the machine's owner, so their `cadre ps` sees it", async () => {
      const app = await appFor(makeDeps());
      const admin = await loggedIn(app, "admin@test.co", "Admin");
      const bob = await loggedIn(app, "bob@test.co", "Bob");
      const workspaceId = await createWorkspace(app, admin.token, "Dev");
      const key = await createAuthKey(app, admin.token, workspaceId, { role: "member" });

      const enroll = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { authKey: key.authKey, publicKey: "bob-machine-pk", name: "bob-laptop" },
      });
      expect(enroll.statusCode).toBe(200);
      expect(enroll.json()).toMatchObject({
        workspaceId,
        role: "member",
        ownerUserId: bob.userId,
        membership: { userId: bob.userId, role: "member" },
      });

      // The symptom in the issue: Bob signs in as a human and asks what he can drive.
      const bobsMachines = await app.inject({
        method: "GET",
        url: "/machines",
        headers: { authorization: `Bearer ${bob.token}` },
      });
      expect(bobsMachines.statusCode).toBe(200);
      expect(bobsMachines.json().map((m: { name: string }) => m.name)).toEqual(["bob-laptop"]);

      // ...and the workspace it belongs to, at the role the key carried.
      const bobsWorkspaces = await app.inject({
        method: "GET",
        url: "/workspaces",
        headers: { authorization: `Bearer ${bob.token}` },
      });
      expect(bobsWorkspaces.statusCode).toBe(200);
      expect(bobsWorkspaces.json()).toEqual([expect.objectContaining({ workspaceId, name: "Dev", role: "member" })]);

      // The admin who minted the key does not lose the machine by not owning it: workspace
      // membership is the layer that keeps it visible to them.
      const adminsMachines = await app.inject({
        method: "GET",
        url: "/machines",
        headers: { authorization: `Bearer ${admin.token}` },
      });
      expect(adminsMachines.json().map((m: { name: string }) => m.name)).toEqual(["bob-laptop"]);
    });

    it("leaves an anonymous enrolment attributed to the minter, and says no human joined", async () => {
      const app = await appFor(makeDeps());
      const admin = await loggedIn(app, "admin@test.co", "Admin");
      const workspaceId = await createWorkspace(app, admin.token);
      const key = await createAuthKey(app, admin.token, workspaceId, { role: "member" });

      const enroll = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        payload: { authKey: key.authKey, publicKey: "headless-pk", name: "build-box" },
      });
      expect(enroll.statusCode).toBe(200);
      expect(enroll.json()).toMatchObject({ ownerUserId: admin.userId, membership: null });
    });

    it("refuses a bearer token that is not a live user token, instead of spending the key anonymously", async () => {
      const app = await appFor(makeDeps());
      const admin = await loggedIn(app, "admin@test.co", "Admin");
      const workspaceId = await createWorkspace(app, admin.token);
      const key = await createAuthKey(app, admin.token, workspaceId);

      const refused = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        headers: { authorization: "Bearer not-a-real-token" },
        payload: { authKey: key.authKey, publicKey: "bob-machine-pk", name: "bob-laptop" },
      });
      expect(refused.statusCode).toBe(401);

      // The single use is still there: a rejected request must not burn the credential, or the
      // teammate's recovery from a bad token is "ask for another key".
      const retry = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        payload: { authKey: key.authKey, publicKey: "bob-machine-pk", name: "bob-laptop" },
      });
      expect(retry.statusCode).toBe(200);
    });

    it("does not promote a redeemer who is already a member at a lower role", async () => {
      const app = await appFor(makeDeps());
      const admin = await loggedIn(app, "admin@test.co", "Admin");
      const bob = await loggedIn(app, "bob@test.co", "Bob");
      const workspaceId = await createWorkspace(app, admin.token);

      const added = await app.inject({
        method: "POST",
        url: `/workspaces/${workspaceId}/members`,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { userId: bob.userId, role: "viewer" },
      });
      expect(added.statusCode).toBe(200);

      // An `admin` key is a legitimate thing to mint; redeeming it must not be a second way to
      // change a role that `PATCH /workspaces/:id/members/:userId` is the route for. A stale key
      // handed out before a demotion would otherwise undo the demotion.
      const key = await createAuthKey(app, admin.token, workspaceId, { role: "admin" });
      const enroll = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { authKey: key.authKey, publicKey: "bob-machine-pk", name: "bob-laptop" },
      });
      expect(enroll.statusCode).toBe(200);
      expect(enroll.json().membership).toEqual({ userId: bob.userId, role: "viewer" });

      const members = await app.inject({
        method: "GET",
        url: `/workspaces/${workspaceId}/members`,
        headers: { authorization: `Bearer ${admin.token}` },
      });
      expect(members.json()).toEqual(expect.arrayContaining([
        expect.objectContaining({ userId: bob.userId, role: "viewer" }),
      ]));
    });

    it("does not demote a redeemer who is already a member at a higher role", async () => {
      const app = await appFor(makeDeps());
      const admin = await loggedIn(app, "admin@test.co", "Admin");
      const workspaceId = await createWorkspace(app, admin.token);
      // The minter is the workspace owner; a `viewer` key redeemed by them must not cost them it.
      const key = await createAuthKey(app, admin.token, workspaceId, { role: "viewer" });

      const enroll = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        headers: { authorization: `Bearer ${admin.token}` },
        payload: { authKey: key.authKey, publicKey: "admin-machine-pk", name: "admin-laptop" },
      });
      expect(enroll.statusCode).toBe(200);
      expect(enroll.json().membership).toEqual({ userId: admin.userId, role: "owner" });
    });

    it("grants no membership for an owner-roled key, rather than an owner one", async () => {
      // `POST /workspaces/:id/auth-keys` refuses `owner`, so the only rows that can carry it are
      // ones written straight into the store — a pre-#50 key, or a compromised database. Redemption
      // fails closed there: the machine enrols, the human does not become an owner.
      const deps = makeDeps();
      const app = await appFor(deps);
      const admin = await loggedIn(app, "admin@test.co", "Admin");
      const bob = await loggedIn(app, "bob@test.co", "Bob");
      const workspaceId = await createWorkspace(app, admin.token);

      const { token, tokenHash } = generateAuthKey();
      await deps.store.createAuthKey({
        tokenHash,
        workspaceId,
        createdByUserId: admin.userId,
        role: "owner",
        name: "legacy owner key",
        maxUses: 1,
        expiresAt: Date.now() + 60_000,
      });

      const enroll = await app.inject({
        method: "POST",
        url: "/enroll/machine",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { authKey: token, publicKey: "bob-machine-pk", name: "bob-laptop" },
      });
      expect(enroll.statusCode).toBe(200);
      expect(enroll.json().membership).toBeNull();
      expect(await deps.store.findWorkspaceMember(workspaceId, bob.userId)).toBeNull();
    });
  });
});
