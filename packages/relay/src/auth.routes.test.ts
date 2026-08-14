import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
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

/** Resolves every caller only once `count` of them have arrived. */
function makeLatch(count: number): () => Promise<void> {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return async () => {
    arrived += 1;
    if (arrived >= count) open();
    await opened;
  };
}

async function loggedInToken(app: FastifyInstance, email = "a@b.co"): Promise<string> {
  await app.inject({ method: "POST", url: "/auth/register", payload: { email, password: "longpass1", displayName: "A" } });
  const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email, password: "longpass1" } });
  return login.json().token;
}

describe("auth account routes", () => {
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

  it("registers, sends verification when required, and verifies", async () => {
    const log = vi.fn();
    const deps = makeDeps({ requireEmailVerification: true, email: new ConsoleEmailTransport(log) });
    const app = await appFor(deps);
    const reg = await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
    expect(reg.statusCode).toBe(200);
    expect(reg.json()).toMatchObject({ emailVerificationRequired: true });
    const line = log.mock.calls.find((c) => String(c[0]).includes("/auth/verify?token="))?.[0];
    expect(line).toEqual(expect.any(String));
    const text = JSON.parse(String(line).split("text=")[1]!);
    const token = new URL(text).searchParams.get("token");
    expect(token).toEqual(expect.any(String));
    const verify = await app.inject({ method: "GET", url: `/auth/verify?token=${token}` });
    expect(verify.statusCode).toBe(200);
  });

  it("registers and is immediately active when verification is disabled", async () => {
    const deps = makeDeps({ requireEmailVerification: false });
    const app = await appFor(deps);
    const reg = await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
    expect(reg.statusCode).toBe(200);
    expect(reg.json()).toMatchObject({ emailVerificationRequired: false });
    const user = await deps.store.findUserByEmail("a@b.co");
    expect(user?.emailVerifiedAt).toEqual(expect.any(Number));
  });

  it("rejects duplicate email with 409", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const payload = { email: "a@b.co", password: "longpass1", displayName: "A" };
    const first = await app.inject({ method: "POST", url: "/auth/register", payload });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({ method: "POST", url: "/auth/register", payload });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: "email already registered" });
  });

  it("rejects malformed body with 400", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const res = await app.inject({ method: "POST", url: "/auth/register", payload: { email: "not-email" } });
    expect(res.statusCode).toBe(400);
  });

  it("logs in with password and refreshes", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "a@b.co", password: "longpass1" } });
    expect(login.statusCode).toBe(200);
    const { token, refreshToken } = login.json();
    expect(token).toEqual(expect.any(String));
    expect(refreshToken).toEqual(expect.any(String));

    const refreshed = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().refreshToken).not.toBe(refreshToken);

    const replay = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });
    expect(replay.statusCode).toBe(401);
  });

  it("redeems a refresh token once when two requests race the same token", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "a@b.co", password: "longpass1" } });
    const { refreshToken } = login.json();

    // Hold every reader until both have read, so the two requests interleave the
    // way concurrent processes do on Postgres: both clear the pre-check on an
    // unrevoked row before either writes. Sequential replay cannot show this —
    // the pre-check masks it — which is why the suite missed the defect.
    const bothHaveRead = makeLatch(2);
    const readRow = deps.store.findRefreshToken.bind(deps.store);
    deps.store.findRefreshToken = async (tokenHash: string) => {
      const row = await readRow(tokenHash);
      await bothHaveRead();
      return row;
    };

    const [a, b] = await Promise.all([
      app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } }),
      app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } }),
    ]);

    // One winner, one 401. Two 200s means a stolen refresh token still buys the
    // thief a live access token after the rightful owner has rotated it.
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 401]);
    expect([a, b].filter((r) => r.statusCode === 200)).toHaveLength(1);
  });

  it("rejects login with wrong password", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "a@b.co", password: "wrong" } });
    expect(login.statusCode).toBe(401);
  });

  it("blocks login when verification required and unverified", async () => {
    const deps = makeDeps({ requireEmailVerification: true });
    const app = await appFor(deps);
    await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "a@b.co", password: "longpass1" } });
    expect(login.statusCode).toBe(403);
    expect(login.json()).toEqual({ error: "email not verified" });
  });

  it("logout revokes the refresh token", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    await app.inject({ method: "POST", url: "/auth/register", payload: { email: "a@b.co", password: "longpass1", displayName: "A" } });
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "a@b.co", password: "longpass1" } });
    const { refreshToken } = login.json();
    const logout = await app.inject({ method: "POST", url: "/auth/logout", payload: { refreshToken } });
    expect(logout.statusCode).toBe(200);
    expect(logout.json()).toEqual({ ok: true });

    const refreshed = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });
    expect(refreshed.statusCode).toBe(401);
  });

  it("registers and lists devices", async () => {
    const app = await appFor(makeDeps());
    const token = await loggedInToken(app);
    const reg = await app.inject({
      method: "POST",
      url: "/auth/devices",
      headers: { authorization: `Bearer ${token}` },
      payload: { publicKey: "pk-dev", kind: "desktop", name: "Lap" },
    });
    expect(reg.statusCode).toBe(200);
    expect(reg.json()).toMatchObject({ publicKey: "pk-dev", kind: "desktop", name: "Lap", revokedAt: null });
    expect(reg.json().deviceId).toEqual(expect.any(String));
    expect(reg.json().createdAt).toEqual(expect.any(String));
    expect(reg.json().lastSeenAt).toEqual(expect.any(String));

    const list = await app.inject({ method: "GET", url: "/auth/devices", headers: { authorization: `Bearer ${token}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toHaveLength(1);
    expect(list.json()[0]).toMatchObject({ deviceId: reg.json().deviceId, publicKey: "pk-dev", kind: "desktop" });
  });

  it("re-registers the same publicKey idempotently", async () => {
    const app = await appFor(makeDeps());
    const token = await loggedInToken(app);
    const payload = { publicKey: "pk-dev", kind: "desktop", name: "Lap" };
    const first = await app.inject({ method: "POST", url: "/auth/devices", headers: { authorization: `Bearer ${token}` }, payload });
    const second = await app.inject({ method: "POST", url: "/auth/devices", headers: { authorization: `Bearer ${token}` }, payload });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().deviceId).toBe(first.json().deviceId);
  });

  it("revokes a device", async () => {
    const app = await appFor(makeDeps());
    const token = await loggedInToken(app);
    const reg = await app.inject({
      method: "POST",
      url: "/auth/devices",
      headers: { authorization: `Bearer ${token}` },
      payload: { publicKey: "pk-dev", kind: "desktop", name: "Lap" },
    });
    const deviceId = reg.json().deviceId;
    const revoked = await app.inject({ method: "DELETE", url: `/auth/devices/${deviceId}`, headers: { authorization: `Bearer ${token}` } });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toEqual({ ok: true });

    const list = await app.inject({ method: "GET", url: "/auth/devices", headers: { authorization: `Bearer ${token}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toHaveLength(1);
    expect(list.json()[0]).toMatchObject({ deviceId, publicKey: "pk-dev" });
    expect(list.json()[0].revokedAt).toEqual(expect.any(String));
  });

  it("rejects unauthenticated device requests with 401", async () => {
    const app = await appFor(makeDeps());
    const post = await app.inject({ method: "POST", url: "/auth/devices", payload: { publicKey: "pk-dev", kind: "desktop", name: "Lap" } });
    expect(post.statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/auth/devices" })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: "/auth/devices/d-1" })).statusCode).toBe(401);
  });
});
