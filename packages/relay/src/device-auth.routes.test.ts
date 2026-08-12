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

async function appFor(apps: FastifyInstance[], deps: AppDeps): Promise<FastifyInstance> {
  const app = await buildApp(deps);
  apps.push(app);
  return app;
}

async function loggedIn(app: FastifyInstance, email = "a@b.co"): Promise<{ token: string; userId: string }> {
  const register = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "longpass1", displayName: "A" },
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

async function startDeviceAuth(app: FastifyInstance, payload: { deviceKind: "cli" | "desktop" | "web"; devicePublicKey?: string }) {
  const start = await app.inject({
    method: "POST",
    url: "/auth/device/start",
    payload,
  });
  expect(start.statusCode).toBe(200);
  return start.json() as {
    deviceCode: string;
    userCode: string;
    verificationUrl: string;
    interval: number;
    expiresAt: string;
  };
}

describe("device auth routes", () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    await Promise.all(apps.map((app) => app.close()));
    apps.length = 0;
  });

  it("starts, approves, and polls to an ok response", async () => {
    const app = await appFor(apps, makeDeps());
    const start = await startDeviceAuth(app, { deviceKind: "cli" });
    expect(start.deviceCode).toEqual(expect.any(String));
    expect(start.userCode).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(start.verificationUrl).toBe(`http://test/device?user_code=${start.userCode}`);
    expect(start.interval).toBe(5);
    expect(start.expiresAt).toEqual(expect.any(String));

    const user = await loggedIn(app);
    const approve = await app.inject({
      method: "POST",
      url: "/auth/device/approve",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { userCode: start.userCode },
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json()).toEqual({ ok: true });

    const poll = await app.inject({
      method: "POST",
      url: "/auth/device/poll",
      payload: { deviceCode: start.deviceCode },
    });
    expect(poll.statusCode).toBe(200);
    expect(poll.json()).toMatchObject({
      status: "ok",
      token: expect.any(String),
      refreshToken: expect.any(String),
      userId: user.userId,
    });
  });

  it("returns authorization_pending before approval", async () => {
    const app = await appFor(apps, makeDeps());
    const start = await startDeviceAuth(app, { deviceKind: "cli" });

    const poll = await app.inject({
      method: "POST",
      url: "/auth/device/poll",
      payload: { deviceCode: start.deviceCode },
    });
    expect(poll.statusCode).toBe(200);
    expect(poll.json()).toEqual({ status: "authorization_pending" });
  });

  it("rejects approving the same request twice", async () => {
    const app = await appFor(apps, makeDeps());
    const start = await startDeviceAuth(app, { deviceKind: "cli" });
    const user = await loggedIn(app);

    const first = await app.inject({
      method: "POST",
      url: "/auth/device/approve",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { userCode: start.userCode },
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: "POST",
      url: "/auth/device/approve",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { userCode: start.userCode },
    });
    expect(second.statusCode).toBe(400);
    expect(second.json()).toEqual({ error: "invalid request" });
  });

  it("rejects approving missing or expired requests", async () => {
    const deps = makeDeps();
    const app = await appFor(apps, deps);
    const user = await loggedIn(app);

    const missing = await app.inject({
      method: "POST",
      url: "/auth/device/approve",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { userCode: "ABCDEFGH" },
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toEqual({ error: "invalid request" });

    await deps.store.createDeviceAuthRequest({
      deviceCodeHash: "expired-hash",
      userCode: "HGFEDCBA",
      deviceKind: "cli",
      expiresAt: Date.now() - 1,
    });
    const expired = await app.inject({
      method: "POST",
      url: "/auth/device/approve",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { userCode: "HGFEDCBA" },
    });
    expect(expired.statusCode).toBe(400);
    expect(expired.json()).toEqual({ error: "invalid request" });
  });

  it("creates a device row when polling an approved desktop request with a public key", async () => {
    const app = await appFor(apps, makeDeps());
    const start = await startDeviceAuth(app, { deviceKind: "desktop", devicePublicKey: "pk-dev" });
    const user = await loggedIn(app);

    const approve = await app.inject({
      method: "POST",
      url: "/auth/device/approve",
      headers: { authorization: `Bearer ${user.token}` },
      payload: { userCode: start.userCode },
    });
    expect(approve.statusCode).toBe(200);

    const poll = await app.inject({
      method: "POST",
      url: "/auth/device/poll",
      payload: { deviceCode: start.deviceCode },
    });
    expect(poll.statusCode).toBe(200);
    expect(poll.json()).toMatchObject({ status: "ok", userId: user.userId, deviceId: expect.any(String) });

    const devices = await app.inject({
      method: "GET",
      url: "/auth/devices",
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(devices.statusCode).toBe(200);
    expect(devices.json()).toEqual([
      expect.objectContaining({
        deviceId: poll.json().deviceId,
        publicKey: "pk-dev",
        kind: "desktop",
        name: "device",
        revokedAt: null,
      }),
    ]);
  });
});
