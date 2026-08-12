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

function provisionPayload(userId: string, devices: string[]) {
  return {
    userId,
    threshold: 2,
    totalShares: devices.length,
    shares: devices.map((deviceId, index) => ({
      guardianDeviceId: deviceId,
      sealedShare: `share-${index}`,
      nonce: `nonce-${index}`,
      senderPublicKey: `sender-${index}`,
    })),
  };
}

describe("guardian recovery share routes", () => {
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

  it("provisions and lists the caller's guardian shares", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");

    const provision = await app.inject({
      method: "POST",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload(owner.userId, ["d-1", "d-2", "d-3"]),
    });
    expect(provision.statusCode).toBe(200);
    expect(provision.json()).toEqual({ ok: true });

    const list = await app.inject({
      method: "GET",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      expect.objectContaining({ userId: owner.userId, guardianDeviceId: "d-1", threshold: 2, totalShares: 3 }),
      expect.objectContaining({ userId: owner.userId, guardianDeviceId: "d-2", threshold: 2, totalShares: 3 }),
      expect.objectContaining({ userId: owner.userId, guardianDeviceId: "d-3", threshold: 2, totalShares: 3 }),
    ]);
  });

  it("lets a guardian fetch every share sealed to one of their devices", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const guardian = await loggedIn(app, "guardian@test.co", "Guardian");
    const d1 = await deps.store.createDevice({ userId: guardian.userId, publicKey: "pk-g1", kind: "desktop", name: "G1" });
    const d2 = await deps.store.createDevice({ userId: guardian.userId, publicKey: "pk-g2", kind: "cli", name: "G2" });

    await app.inject({
      method: "POST",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload(owner.userId, [d1.id, d2.id, "third-device"]),
    });

    const fetch = await app.inject({
      method: "GET",
      url: `/auth/recovery/shares/${owner.userId}`,
      headers: { authorization: `Bearer ${guardian.token}` },
    });
    expect(fetch.statusCode).toBe(200);
    expect(fetch.json().map((share: { guardianDeviceId: string }) => share.guardianDeviceId).sort()).toEqual([d1.id, d2.id].sort());
  });

  it("returns 404 when the caller owns no guardian device for the target user", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const stranger = await loggedIn(app, "stranger@test.co", "Stranger");

    await app.inject({
      method: "POST",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload(owner.userId, ["d-1", "d-2"]),
    });

    const fetch = await app.inject({
      method: "GET",
      url: `/auth/recovery/shares/${owner.userId}`,
      headers: { authorization: `Bearer ${stranger.token}` },
    });
    expect(fetch.statusCode).toBe(404);
  });

  it("re-provisioning replaces previous shares", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");

    await app.inject({
      method: "POST",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload(owner.userId, ["old-1", "old-2"]),
    });
    const second = await app.inject({
      method: "POST",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload(owner.userId, ["new-1", "new-2", "new-3"]),
    });
    expect(second.statusCode).toBe(200);

    const shares = await deps.store.listRecoveryShares(owner.userId);
    expect(shares.map((share) => share.guardianDeviceId)).toEqual(["new-1", "new-2", "new-3"]);
  });

  it("deletes the caller's shares", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");

    await app.inject({
      method: "POST",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload(owner.userId, ["d-1", "d-2"]),
    });
    const del = await app.inject({
      method: "DELETE",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ ok: true });
    expect(await deps.store.listRecoveryShares(owner.userId)).toEqual([]);
  });

  it("rejects provisioning shares for a different user", async () => {
    const deps = makeDeps();
    const app = await appFor(deps);
    const owner = await loggedIn(app, "owner@test.co", "Owner");
    const other = await loggedIn(app, "other@test.co", "Other");

    const provision = await app.inject({
      method: "POST",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${owner.token}` },
      payload: provisionPayload(other.userId, ["d-1", "d-2"]),
    });
    expect(provision.statusCode).toBe(403);
  });
});
