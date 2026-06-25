import nacl from "tweetnacl";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { RelayAuth } from "./auth.js";
import { b64, b64decode } from "./crypto.js";
import { InMemoryRelayStore } from "./store.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { turnCredential } from "./turn.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

async function authenticate(app: FastifyInstance, kp: nacl.SignKeyPair): Promise<string> {
  const ch = await app.inject({ method: "POST", url: "/auth/challenge", payload: { publicKey: b64(kp.publicKey) } });
  const { challengeId, nonce } = ch.json();
  const signature = b64(nacl.sign.detached(b64decode(nonce), kp.secretKey));
  const v = await app.inject({ method: "POST", url: "/auth/verify", payload: { challengeId, signature } });
  expect(v.statusCode).toBe(200);
  return v.json().token as string;
}

async function createMachineAuthKey(app: FastifyInstance, token: string): Promise<{ authKey: string; workspaceId: string }> {
  const workspace = await app.inject({
    method: "POST",
    url: "/workspaces",
    headers: { authorization: `Bearer ${token}` },
    payload: { name: "Core" },
  });
  expect(workspace.statusCode).toBe(200);

  const key = await app.inject({
    method: "POST",
    url: `/workspaces/${workspace.json().workspaceId}/auth-keys`,
    headers: { authorization: `Bearer ${token}` },
    payload: { name: "Machine setup", role: "member", maxUses: 1 },
  });
  expect(key.statusCode).toBe(200);
  return { authKey: key.json().authKey, workspaceId: workspace.json().workspaceId };
}

describe("relay app", () => {
  let app: FastifyInstance;
  let store: InMemoryRelayStore;
  let shareEvents: EventEmitter;
  let presence: InMemoryPresenceTracker;
  let auth: RelayAuth;
  let online: Set<string>;
  let capabilities: Map<string, import("@cadre/protocol").Vendor[]>;
  const adminKp = nacl.sign.keyPair();

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    shareEvents = new EventEmitter();
    presence = new InMemoryPresenceTracker();
    auth = new RelayAuth(SECRET);
    online = new Set();
    capabilities = new Map();
    app = await buildApp({
      store,
      shareEvents,
      auth,
      online,
      capabilities,
      presence,
      bootstrapAdminPublicKey: b64(adminKp.publicKey),
      inviteTtlMs: 900_000,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it("bootstraps the admin and authenticates them", async () => {
    const token = await authenticate(app, adminKp);
    expect(token.length).toBeGreaterThan(20);
  });

  it("rejects auth for unknown keys with a uniform 401", async () => {
    const stranger = nacl.sign.keyPair();
    const ch = await app.inject({ method: "POST", url: "/auth/challenge", payload: { publicKey: b64(stranger.publicKey) } });
    const { challengeId, nonce } = ch.json();
    const signature = b64(nacl.sign.detached(b64decode(nonce), stranger.secretKey));
    const v = await app.inject({ method: "POST", url: "/auth/verify", payload: { challengeId, signature } });
    expect(v.statusCode).toBe(401);
    expect(v.json()).toEqual({ error: "unauthorized" });
  });

  it("returns gone for legacy user invites", async () => {
    const adminToken = await authenticate(app, adminKp);
    const inv = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "user" },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(inv.statusCode).toBe(410);
    expect(inv.json()).toEqual({ error: "user invites have been replaced by open signup" });
  });

  it("returns gone for legacy user and machine invites", async () => {
    const memberKp = nacl.sign.keyPair();
    await store.createUser(b64(memberKp.publicKey), "Member");
    const memberToken = await authenticate(app, memberKp);
    const userInvite = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "user" },
      headers: { authorization: `Bearer ${memberToken}` },
    });
    expect(userInvite.statusCode).toBe(410);
    expect(userInvite.json()).toEqual({ error: "user invites have been replaced by open signup" });
    const machineInvite = await app.inject({
      method: "POST", url: "/invites", payload: { kind: "machine" },
      headers: { authorization: `Bearer ${memberToken}` },
    });
    expect(machineInvite.statusCode).toBe(410);
    expect(machineInvite.json()).toEqual({ error: "machine invites have been replaced by auth keys" });
  });

  it("pairs a machine and lists it in the registry with online flag", async () => {
    const adminToken = await authenticate(app, adminKp);
    const { authKey } = await createMachineAuthKey(app, adminToken);
    const machineKp = nacl.sign.keyPair();
    const enroll = await app.inject({
      method: "POST", url: "/enroll/machine",
      payload: { authKey, publicKey: b64(machineKp.publicKey), name: "dev-box" },
    });
    expect(enroll.statusCode).toBe(200);
    const machineId = enroll.json().machineId as string;
    online.add(machineId);
    const list = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${adminToken}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      { machineId, name: "dev-box", online: true, lastSeenAt: expect.any(String), capabilities: [] },
    ]);
    const sessions = await app.inject({
      method: "GET", url: `/machines/${machineId}/sessions`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(sessions.statusCode).toBe(200);
    expect(sessions.json()).toEqual([]);
  });

  it("lists machine capabilities from the in-memory map", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machine = await store.createMachine("pk-cap", "cap-box", admin.id);
    online.add(machine.id);
    capabilities.set(machine.id, ["codex"]);
    const list = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${adminToken}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      { machineId: machine.id, name: "cap-box", online: true, lastSeenAt: expect.any(String), capabilities: ["codex"] },
    ]);
  });

  it("rejects registry reads without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/machines" });
    expect(res.statusCode).toBe(401);
  });

  it("serves key grants to the machine owner only", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const { authKey } = await createMachineAuthKey(app, adminToken);
    const machineKp = nacl.sign.keyPair();
    const enroll = await app.inject({
      method: "POST", url: "/enroll/machine",
      payload: { authKey, publicKey: b64(machineKp.publicKey), name: "dev-box" },
    });
    const machineId = enroll.json().machineId as string;
    await store.upsertKeyGrant({
      scope: "machine", machineId, granteeUserId: admin.id,
      boxedKey: "bk", nonce: "n", senderPublicKey: b64(machineKp.publicKey),
    });

    const ok = await app.inject({ method: "GET", url: `/machines/${machineId}/keys`, headers: { authorization: `Bearer ${adminToken}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toHaveLength(1);
    expect(ok.json()[0].boxedKey).toBe("bk");

    // non-owner user -> uniform 401
    const strangerKp = nacl.sign.keyPair();
    await store.createUser(b64(strangerKp.publicKey), "Stranger");
    const strangerToken = await authenticate(app, strangerKp);
    const denied = await app.inject({ method: "GET", url: `/machines/${machineId}/keys`, headers: { authorization: `Bearer ${strangerToken}` } });
    expect(denied.statusCode).toBe(401);
    const noAuth = await app.inject({ method: "GET", url: `/machines/${machineId}/keys` });
    expect(noAuth.statusCode).toBe(401);
  });

  it("serves the machine owner to the machine itself and to the owner", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const { authKey } = await createMachineAuthKey(app, adminToken);
    const machineKp = nacl.sign.keyPair();
    const enroll = await app.inject({
      method: "POST", url: "/enroll/machine",
      payload: { authKey, publicKey: b64(machineKp.publicKey), name: "dev-box" },
    });
    const machineId = enroll.json().machineId as string;
    const machineToken = await authenticate(app, machineKp);

    const asMachine = await app.inject({ method: "GET", url: `/machines/${machineId}/owner`, headers: { authorization: `Bearer ${machineToken}` } });
    expect(asMachine.statusCode).toBe(200);
    expect(asMachine.json()).toEqual({ userId: admin.id, publicKey: b64(adminKp.publicKey), displayName: expect.any(String) });

    const asOwner = await app.inject({ method: "GET", url: `/machines/${machineId}/owner`, headers: { authorization: `Bearer ${adminToken}` } });
    expect(asOwner.statusCode).toBe(200);

    const noAuth = await app.inject({ method: "GET", url: `/machines/${machineId}/owner` });
    expect(noAuth.statusCode).toBe(401);
  });

  it("lists users with online flags for authenticated callers", async () => {
    const adminToken = await authenticate(app, adminKp);
    await presence.addOnline((await store.findUserByPublicKey(b64(adminKp.publicKey)))!.id);
    const res = await app.inject({ method: "GET", url: "/users", headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { userId: expect.any(String), displayName: "admin", online: true },
    ]);
    expect((await app.inject({ method: "GET", url: "/users" })).statusCode).toBe(401);
  });

  it("serves STUN-only ICE servers when TURN is unconfigured", async () => {
    const stunApp = await buildApp({
      store, auth, online, capabilities, presence, shareEvents, inviteTtlMs: 900_000,
      iceConfig: { stunUrl: "stun:relay:3478" },
    });
    const token = await authenticate(stunApp, adminKp);
    const res = await stunApp.inject({ method: "GET", url: "/ice-servers", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ iceServers: [{ urls: ["stun:relay:3478"] }], ttlSeconds: 3600 });
  });

  it("issues ephemeral TURN credentials when configured", async () => {
    const turnApp = await buildApp({
      store, auth, online, capabilities, presence, shareEvents, inviteTtlMs: 900_000,
      iceConfig: { stunUrl: "stun:relay:3478", turnUrl: "turn:relay:3478", turnTlsUrl: "turns:relay:5349", turnSecret: "sek", turnTtlSeconds: 600 },
    });
    const token = await authenticate(turnApp, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const body = (await turnApp.inject({ method: "GET", url: "/ice-servers", headers: { authorization: `Bearer ${token}` } })).json();
    expect(body.ttlSeconds).toBe(600);
    const turn = body.iceServers.find((s: { urls: string[] }) => s.urls[0].startsWith("turn:"));
    expect(turn.urls).toEqual(["turn:relay:3478", "turns:relay:5349"]);
    const [expiry, id] = turn.username.split(":");
    expect(id).toBe(admin.id);
    // credential matches an independent computation for that username
    expect(turn.credential).toBe(turnCredential("sek", admin.id, 600, Number(expiry) * 1000 - 600 * 1000).credential);
  });

  it("rejects /ice-servers without auth", async () => {
    const res = await app.inject({ method: "GET", url: "/ice-servers" });
    expect(res.statusCode).toBe(401);
  });

  it("serves the static web bundle with SPA fallbacks and preserves API routes", async () => {
    const webRoot = mkdtempSync(join(tmpdir(), "cadre-relay-web-"));
    const marker = "cadre-web-bundle-marker";
    writeFileSync(join(webRoot, "index.html"), `<main>${marker}</main>`);
    const staticApp = await buildApp({
      store, auth, online, capabilities, presence, shareEvents, inviteTtlMs: 900_000, webRoot,
    });
    try {
      const root = await staticApp.inject({ method: "GET", url: "/" });
      expect(root.statusCode).toBe(200);
      expect(root.body).toContain(marker);

      const login = await staticApp.inject({ method: "GET", url: "/login" });
      expect(login.statusCode).toBe(200);
      expect(login.body).toContain(marker);

      const missingAsset = await staticApp.inject({ method: "GET", url: "/assets/missing.js" });
      expect(missingAsset.statusCode).toBe(404);

      const api = await staticApp.inject({ method: "POST", url: "/auth/login" });
      expect(api.statusCode).toBe(400);
    } finally {
      await staticApp.close();
    }
  });

  it("creates and lists machine shares (owner-only create)", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machine = await store.createMachine("pk-m", "box", admin.id);
    const sharee = await store.createUser("pk-sharee", "Bob");

    const pushed: unknown[] = [];
    shareEvents.on("share", (share) => pushed.push(share));

    const created = await app.inject({
      method: "POST", url: `/machines/${machine.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { userId: sharee.id, role: "observer" },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toEqual({ machineId: machine.id, userId: sharee.id, role: "observer" });
    expect(pushed).toEqual([
      { machineId: machine.id, userId: sharee.id, role: "observer", publicKey: "pk-sharee", displayName: "Bob" },
    ]);

    const listed = await app.inject({
      method: "GET", url: `/machines/${machine.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(listed.json()).toEqual([
      { machineId: machine.id, userId: sharee.id, role: "observer", publicKey: "pk-sharee", displayName: "Bob" },
    ]);
  });

  it("emits observer share events for workspace viewers on workspace machines", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: admin.id });
    const machine = await store.createMachine("pk-ws-viewer", "box", admin.id, workspace.id);
    const viewer = await store.createUser("pk-viewer", "Viewer");
    const pushed: unknown[] = [];
    shareEvents.on("share", (share) => pushed.push(share));

    const created = await app.inject({
      method: "POST", url: `/workspaces/${workspace.id}/members`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { userId: viewer.id, role: "viewer" },
    });

    expect(created.statusCode).toBe(200);
    expect(pushed).toEqual([
      { machineId: machine.id, userId: viewer.id, role: "observer", publicKey: "pk-viewer", displayName: "Viewer" },
    ]);

    const listed = await app.inject({
      method: "GET", url: `/machines/${machine.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual([
      { machineId: machine.id, userId: viewer.id, role: "observer", publicKey: "pk-viewer", displayName: "Viewer" },
    ]);
  });

  it("emits collaborator share events for workspace members on workspace machines", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: admin.id });
    const machine = await store.createMachine("pk-ws-member", "box", admin.id, workspace.id);
    const member = await store.createUser("pk-member", "Member");
    const pushed: unknown[] = [];
    shareEvents.on("share", (share) => pushed.push(share));

    const created = await app.inject({
      method: "POST", url: `/workspaces/${workspace.id}/members`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { userId: member.id, role: "member" },
    });

    expect(created.statusCode).toBe(200);
    expect(pushed).toEqual([
      { machineId: machine.id, userId: member.id, role: "collaborator", publicKey: "pk-member", displayName: "Member" },
    ]);
  });

  it("rejects share creation by non-owners and for unknown users", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machine = await store.createMachine("pk-m2", "box2", "someone-else");
    expect((await app.inject({
      method: "POST", url: `/machines/${machine.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { userId: admin.id, role: "collaborator" },
    })).statusCode).toBe(401); // uniform deny: not the owner

    const owned = await store.createMachine("pk-m3", "box3", admin.id);
    expect((await app.inject({
      method: "POST", url: `/machines/${owned.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { userId: "no-such-user", role: "collaborator" },
    })).statusCode).toBe(400); // sharee must exist

    expect((await app.inject({
      method: "POST", url: `/machines/${owned.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { userId: admin.id, role: "observer" },
    })).statusCode).toBe(400); // self-share would downgrade the owner
  });

  it("serves key grants to sharees", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machine = await store.createMachine("pk-m4", "box4", "other-owner");
    await store.upsertShare(machine.id, admin.id, "collaborator");
    await store.upsertKeyGrant({
      scope: "machine", machineId: machine.id, granteeUserId: admin.id,
      boxedKey: "bk", nonce: "n", senderPublicKey: "spk",
    });
    const res = await app.inject({
      method: "GET", url: `/machines/${machine.id}/keys`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
  });
});
