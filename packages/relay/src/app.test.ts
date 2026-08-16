import { SignJWT } from "jose";
import nacl from "tweetnacl";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { MachineAdvertisements } from "./advertisements.js";
import { buildApp } from "./app.js";
import { RelayAuth } from "./auth.js";
import { b64, b64decode } from "./crypto.js";
import { InMemoryRelayStore } from "./store.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { turnCredential } from "./turn.js";
import { WriterGenerationRefused } from "./writer-generation.js";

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
  let advertisements: MachineAdvertisements;
  const adminKp = nacl.sign.keyPair();

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    shareEvents = new EventEmitter();
    presence = new InMemoryPresenceTracker();
    auth = new RelayAuth(SECRET);
    online = new Set();
    advertisements = new Map();
    app = await buildApp({
      store,
      shareEvents,
      auth,
      online,
      advertisements,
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
    advertisements.set(machine.id, { capabilities: ["codex"] });
    const list = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${adminToken}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      { machineId: machine.id, name: "cap-box", online: true, lastSeenAt: expect.any(String), capabilities: ["codex"] },
    ]);
  });

  /**
   * `GET /machines` is where a relay-mode client learns what a machine can do — it is fetched once at
   * start-up, before any registry event arrives, so a spawn surface opened straight afterwards is
   * answering "terminal?" from this response alone.
   */
  it("lists machine adapters, and omits the key for a machine that advertised none", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const advertised = await store.createMachine("pk-adapters", "pty-box", admin.id);
    const silent = await store.createMachine("pk-silent", "old-box", admin.id);
    online.add(advertised.id);
    online.add(silent.id);
    advertisements.set(advertised.id, {
      capabilities: ["claude"],
      adapters: [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }],
    });
    advertisements.set(silent.id, { capabilities: ["claude"] });

    const list = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${adminToken}` } });
    expect(list.statusCode).toBe(200);
    const rows = list.json() as Record<string, unknown>[];
    const advertisedRow = rows.find((row) => row.machineId === advertised.id)!;
    const silentRow = rows.find((row) => row.machineId === silent.id)!;
    expect(advertisedRow.adapters).toEqual([{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }]);
    // Not `[]`: an older uplink that never advertised must not be reported as able to run nothing.
    expect(Object.prototype.hasOwnProperty.call(silentRow, "adapters")).toBe(false);
    expect(silentRow.capabilities).toEqual(["claude"]);
  });

  it("rejects registry reads without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/machines" });
    expect(res.statusCode).toBe(401);
  });

  /**
   * Every other bearer test here sends a token minted by `/auth/verify`, which always carries a
   * well-formed `kind`. So the routes were only ever asked "is this signed?" and never "is this the
   * kind of principal I accept?" — deleting the `kind` guard in `checkToken` changed no test's
   * result. These forge tokens with the relay's own secret and a hand-written claim set: the
   * signature is genuine, only the shape is wrong.
   *
   * The two groups below are not equally load-bearing, and the split is deliberate:
   *
   * - `KIND_AGNOSTIC` routes read `readBearerPrincipal` and accept a principal of either kind, so
   *   they hand a shapeless principal straight to the role resolver. These are the ones whose 401
   *   *only* the `kind` guard produces — deleting it turns each into a 200.
   * - `USER_ONLY` routes read `readUserPrincipal`, which fails closed on an absent `kind` by itself
   *   (`undefined !== "user"`). Their 401 is still correct to assert, but it survives deletion of
   *   the guard, so it is not evidence about it. Listing them separately keeps the strong
   *   assertions from being diluted by the weak ones.
   */
  describe("bearer tokens with a confused kind claim", () => {
    async function forge(claims: Record<string, unknown>, subject: string): Promise<string> {
      return await new SignJWT(claims)
        .setProtectedHeader({ alg: "HS256" })
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(SECRET);
    }

    /** Something real to leak: the admin owns a machine with a session, so a 200 is not an empty list. */
    async function realTargets(): Promise<{ adminToken: string; adminId: string; machineId: string }> {
      const adminToken = await authenticate(app, adminKp);
      const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
      const machine = await store.createMachine("pk-shape", "shape-box", admin.id);
      await store.upsertSession({
        sessionId: "s-shape", machineId: machine.id, state: "alive" as const, status: "running",
        encryptedMeta: "blob", updatedAt: new Date().toISOString(),
      });
      return { adminToken, adminId: admin.id, machineId: machine.id };
    }

    const KIND_AGNOSTIC = (machineId: string) => [
      "/machines",
      `/machines/${machineId}/sessions`,
      "/users",
      "/ice-servers",
    ];
    const USER_ONLY = ["/workspaces"];

    it("serves a forged-but-well-formed user token, so the refusals below are the kind guard", async () => {
      const { machineId, adminId } = await realTargets();
      const wellFormed = await forge({ kind: "user" }, adminId);
      for (const url of [...KIND_AGNOSTIC(machineId), ...USER_ONLY]) {
        const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${wellFormed}` } });
        expect(res.statusCode, url).toBe(200);
      }
      const machines = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${wellFormed}` } });
      expect(machines.json()).toEqual([expect.objectContaining({ machineId })]);
    });

    it("refuses a correctly signed token with no kind claim on every bearer route", async () => {
      const { machineId, adminId } = await realTargets();
      const noKind = await forge({}, adminId);
      for (const url of [...KIND_AGNOSTIC(machineId), ...USER_ONLY]) {
        const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${noKind}` } });
        expect(res.statusCode, url).toBe(401);
        expect(res.json(), url).toEqual({ error: "unauthorized" });
      }
    });

    it("refuses correctly signed tokens whose kind claim is null or unrecognised", async () => {
      const { machineId, adminId } = await realTargets();
      for (const claims of [{ kind: null }, { kind: "admin" }, { kind: "root" }, { kind: 1 }, { kind: ["user"] }]) {
        const token = await forge(claims, adminId);
        for (const url of [...KIND_AGNOSTIC(machineId), ...USER_ONLY]) {
          const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
          expect(res.statusCode, `${url} with kind=${JSON.stringify(claims.kind)}`).toBe(401);
        }
      }
    });

    it("refuses a kind-less token minted for a machine subject", async () => {
      // The *other* direction of the same confusion: with no `kind`, the
      // `principal.kind === "machine"` self-service branches stop matching and the machine id is
      // resolved as if it were a user id.
      //
      // `/machines` is the assertion that pins the guard here, and it is the surprising one: a
      // machine id resolves to no role, so the role-filtered branch answers `200 []` rather than
      // refusing. "An empty list instead of a 401" is a silent authentication bypass — the caller
      // is admitted, and only the emptiness of the workspace hides it. The two `:id`-scoped routes
      // below answer 401 either way (a machine id is nobody's user id, so the ladder finds
      // nothing); they are kept as boundary assertions, not as evidence about the guard.
      const { machineId } = await realTargets();
      for (const claims of [{}, { kind: null }, { kind: "Machine" }]) {
        const token = await forge(claims, machineId);
        const label = JSON.stringify(claims);
        for (const url of ["/machines", `/machines/${machineId}/sessions`, `/machines/${machineId}/owner`]) {
          const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
          expect(res.statusCode, `${url} with ${label}`).toBe(401);
        }
      }

      // Control: the same forging with `kind: "machine"` is served its own machine and sessions.
      const wellFormed = await forge({ kind: "machine" }, machineId);
      const ok = await app.inject({
        method: "GET", url: `/machines/${machineId}/sessions`,
        headers: { authorization: `Bearer ${wellFormed}` },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual([expect.objectContaining({ sessionId: "s-shape" })]);
      const self = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${wellFormed}` } });
      expect(self.statusCode).toBe(200);
      expect(self.json()).toEqual([expect.objectContaining({ machineId })]);
    });
  });

  /**
   * The registry used to list every machine on the relay to any enrolled user, and serve any
   * machine's session list to them too. On a shared deployment that hands one tenant the names,
   * liveness and session inventory of every other tenant's hosts.
   */
  it("hides machines and their sessions from a user with no relationship to them", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machine = await store.createMachine("pk-private", "private-box", admin.id);
    await store.upsertSession({
      sessionId: "s-secret", machineId: machine.id, state: "alive" as const, status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });

    const strangerKp = nacl.sign.keyPair();
    await store.createUser(b64(strangerKp.publicKey), "Stranger");
    const strangerToken = await authenticate(app, strangerKp);

    const ownerList = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${adminToken}` } });
    expect(ownerList.json().map((m: { machineId: string }) => m.machineId)).toEqual([machine.id]);

    const strangerList = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${strangerToken}` } });
    expect(strangerList.statusCode).toBe(200);
    expect(strangerList.json()).toEqual([]);

    // Uniform 401, not 403: "exists but not yours" must not be distinguishable from "no such machine".
    const strangerSessions = await app.inject({
      method: "GET", url: `/machines/${machine.id}/sessions`, headers: { authorization: `Bearer ${strangerToken}` },
    });
    expect(strangerSessions.statusCode).toBe(401);
    const ownerSessions = await app.inject({
      method: "GET", url: `/machines/${machine.id}/sessions`, headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(ownerSessions.json().map((s: { sessionId: string }) => s.sessionId)).toEqual(["s-secret"]);
  });

  it("shows a machine to a user it is shared with, and to the machine itself", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machineKp = nacl.sign.keyPair();
    const machine = await store.createMachine(b64(machineKp.publicKey), "shared-box", admin.id);
    const shareeKp = nacl.sign.keyPair();
    const sharee = await store.createUser(b64(shareeKp.publicKey), "Sharee");
    await store.upsertShare(machine.id, sharee.id, "observer");
    const shareeToken = await authenticate(app, shareeKp);
    void adminToken;

    const shareeList = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${shareeToken}` } });
    expect(shareeList.json().map((m: { machineId: string }) => m.machineId)).toEqual([machine.id]);

    // A machine principal sees itself and nothing else — it holds no user role anywhere.
    await store.createMachine("pk-unrelated", "someone-elses-box", sharee.id);
    const machineToken = await authenticate(app, machineKp);
    const selfList = await app.inject({ method: "GET", url: "/machines", headers: { authorization: `Bearer ${machineToken}` } });
    expect(selfList.json().map((m: { machineId: string }) => m.machineId)).toEqual([machine.id]);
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

  // The tenancy boundary. Before this, `GET /users` answered every principal with every user on
  // the relay -- the enumeration surface that made #102's escalation practical, and the same leak
  // `GET /machines` was narrowed to close.
  it("shows only the users the caller shares a workspace with", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;

    const colleague = await store.createUser("pk-colleague", "colleague");
    const stranger = await store.createUser("pk-stranger", "stranger");

    const ours = await store.createWorkspace({ name: "Ours", ownerUserId: admin.id });
    await store.upsertWorkspaceMember({ workspaceId: ours.id, userId: colleague.id, role: "member" });
    // The stranger is in a workspace of their own, so they exist and are invisible -- which is a
    // different assertion from "no other users exist".
    const theirs = await store.createWorkspace({ name: "Theirs", ownerUserId: stranger.id });
    expect(theirs.id).not.toBe(ours.id);

    const res = await app.inject({ method: "GET", url: "/users", headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.statusCode).toBe(200);
    const names = (res.json() as { displayName: string }[]).map((u) => u.displayName).sort();
    expect(names).toEqual(["admin", "colleague"]);
  });

  // No daemon path reads this route, and a machine token carrying the whole user directory was
  // the widest reach any credential had here.
  it("refuses a machine token", async () => {
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machineKp = nacl.sign.keyPair();
    await store.createMachine(b64(machineKp.publicKey), "box", admin.id);
    const machineToken = await authenticate(app, machineKp);
    const res = await app.inject({ method: "GET", url: "/users", headers: { authorization: `Bearer ${machineToken}` } });
    expect(res.statusCode).toBe(401);
  });

  it("serves STUN-only ICE servers when TURN is unconfigured", async () => {
    const stunApp = await buildApp({
      store, auth, online, advertisements, presence, shareEvents, inviteTtlMs: 900_000,
      iceConfig: { stunUrl: "stun:relay:3478" },
    });
    const token = await authenticate(stunApp, adminKp);
    const res = await stunApp.inject({ method: "GET", url: "/ice-servers", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ iceServers: [{ urls: ["stun:relay:3478"] }], ttlSeconds: 3600 });
  });

  it("issues ephemeral TURN credentials when configured", async () => {
    const turnApp = await buildApp({
      store, auth, online, advertisements, presence, shareEvents, inviteTtlMs: 900_000,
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

  describe("recovery key endpoints", () => {
    it("provisions once, reports status, serves code-wrap", async () => {
      const user = await store.createUserWithPassword({ email: "rk@e.co", passwordHash: "h", displayName: "RK" });
      const token = await auth.issueToken({ kind: "user", id: user.id });
      const dev = await store.createDevice({ userId: user.id, publicKey: "edpk", kind: "desktop", name: "D" });

      const provision = await app.inject({
        method: "POST", url: "/auth/recovery/provision",
        headers: { authorization: `Bearer ${token}` },
        payload: {
          recoveryPublicKey: "UPK",
          recoveryCodeWrap: '{"salt":"s","nonce":"n","ciphertext":"c"}',
          deviceWraps: [{ deviceId: dev.id, boxed: "b", nonce: "n", senderPublicKey: "edpk" }],
        },
      });
      expect(provision.statusCode).toBe(200);

      const status = await app.inject({ method: "GET", url: "/auth/recovery/status", headers: { authorization: `Bearer ${token}` } });
      expect(status.json()).toMatchObject({ provisioned: true, recoveryPublicKey: "UPK", devicesMissingWrap: [] });

      const reprovision = await app.inject({
        method: "POST", url: "/auth/recovery/provision",
        headers: { authorization: `Bearer ${token}` },
        payload: { recoveryPublicKey: "UPK2", recoveryCodeWrap: "x", deviceWraps: [] },
      });
      expect(reprovision.statusCode).toBe(409);

      const codeWrap = await app.inject({ method: "GET", url: "/auth/recovery/code-wrap", headers: { authorization: `Bearer ${token}` } });
      expect(codeWrap.json()).toMatchObject({ recoveryPublicKey: "UPK", recoveryCodeWrap: '{"salt":"s","nonce":"n","ciphertext":"c"}' });
    });

    it("reports a sibling device missing its wrap, then fulfils it", async () => {
      const user = await store.createUserWithPassword({ email: "sib@e.co", passwordHash: "h", displayName: "S" });
      const token = await auth.issueToken({ kind: "user", id: user.id });
      const d1 = await store.createDevice({ userId: user.id, publicKey: "ed1", kind: "desktop", name: "D1" });
      const d2 = await store.createDevice({ userId: user.id, publicKey: "ed2", kind: "cli", name: "D2" });
      await app.inject({ method: "POST", url: "/auth/recovery/provision", headers: { authorization: `Bearer ${token}` },
        payload: { recoveryPublicKey: "UPK", recoveryCodeWrap: "w", deviceWraps: [{ deviceId: d1.id, boxed: "b1", nonce: "n1", senderPublicKey: "ed1" }] } });

      const status = await app.inject({ method: "GET", url: "/auth/recovery/status", headers: { authorization: `Bearer ${token}` } });
      expect(status.json().devicesMissingWrap).toEqual([d2.id]);

      const fulfil = await app.inject({ method: "POST", url: "/auth/recovery/wrap", headers: { authorization: `Bearer ${token}` },
        payload: { deviceId: d2.id, boxed: "b2", nonce: "n2", senderPublicKey: "ed1" } });
      expect(fulfil.statusCode).toBe(200);

      const wrap = await app.inject({ method: "GET", url: `/auth/recovery/wrap/${d2.id}`, headers: { authorization: `Bearer ${token}` } });
      expect(wrap.json()).toMatchObject({ recoveryPublicKey: "UPK", boxed: "b2", nonce: "n2", senderPublicKey: "ed1" });
    });

    it("401s without a user bearer token", async () => {
      expect((await app.inject({ method: "GET", url: "/auth/recovery/status" })).statusCode).toBe(401);
    });
  });

  it("serves the static web bundle with SPA fallbacks and preserves API routes", async () => {
    const webRoot = mkdtempSync(join(tmpdir(), "cadre-relay-web-"));
    const marker = "cadre-web-bundle-marker";
    writeFileSync(join(webRoot, "index.html"), `<main>${marker}</main>`);
    const staticApp = await buildApp({
      store, auth, online, advertisements, presence, shareEvents, inviteTtlMs: 900_000, webRoot,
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

  it("serves API-only when webRoot does not exist, without registering SPA routes", async () => {
    // WEB_ROOT has a non-empty default pointing inside the image, so the old truthiness
    // guard always registered @fastify/static. With no bundle present that advertised
    // /login, /device etc. as routes that could only ever 404.
    const missingWebRoot = join(tmpdir(), `cadre-relay-web-absent-${randomUUID()}`);
    expect(existsSync(missingWebRoot)).toBe(false);

    const apiOnlyApp = await buildApp({
      store, auth, online, advertisements, presence, shareEvents, inviteTtlMs: 900_000,
      webRoot: missingWebRoot,
    });
    try {
      await apiOnlyApp.ready();
      const api = await apiOnlyApp.inject({ method: "POST", url: "/auth/login" });
      expect(api.statusCode).toBe(400);

      for (const path of ["/login", "/register", "/verify", "/device"]) {
        expect(apiOnlyApp.hasRoute({ method: "GET", url: path })).toBe(false);
      }
      expect((await apiOnlyApp.inject({ method: "GET", url: "/" })).statusCode).toBe(404);
    } finally {
      await apiOnlyApp.close();
    }
  });

  it("serves API-only when webRoot is a file rather than a directory", async () => {
    // @fastify/static throws '"root" option must point to a directory' here, which
    // would abort buildApp and take the whole relay down at boot.
    const dir = mkdtempSync(join(tmpdir(), "cadre-relay-web-file-"));
    const notADirectory = join(dir, "web");
    writeFileSync(notADirectory, "not a bundle");

    const apiOnlyApp = await buildApp({
      store, auth, online, advertisements, presence, shareEvents, inviteTtlMs: 900_000,
      webRoot: notADirectory,
    });
    try {
      await apiOnlyApp.ready();
      expect((await apiOnlyApp.inject({ method: "POST", url: "/auth/login" })).statusCode).toBe(400);
      expect(apiOnlyApp.hasRoute({ method: "GET", url: "/device" })).toBe(false);
    } finally {
      await apiOnlyApp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a relative webRoot", async () => {
    // WEB_ROOT is operator-supplied and @fastify/static throws '"root" option must be
    // an absolute path' - another way a configured bundle could take the relay down.
    const dir = mkdtempSync(join(tmpdir(), "cadre-relay-web-rel-"));
    const marker = "cadre-relative-web-root";
    writeFileSync(join(dir, "index.html"), `<main>${marker}</main>`);
    const relativeWebRoot = relative(process.cwd(), dir);
    expect(isAbsolute(relativeWebRoot)).toBe(false);

    const staticApp = await buildApp({
      store, auth, online, advertisements, presence, shareEvents, inviteTtlMs: 900_000,
      webRoot: relativeWebRoot,
    });
    try {
      const root = await staticApp.inject({ method: "GET", url: "/" });
      expect(root.statusCode).toBe(200);
      expect(root.body).toContain(marker);
    } finally {
      await staticApp.close();
      rmSync(dir, { recursive: true, force: true });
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

  // Issue #104 item 6 / authorization matrix §C-8: until this route existed there was no share
  // revocation path at all — an explicit share, once granted, was permanent short of a database
  // edit, and the observer share that downgrades a workspace manager could not be undone.
  describe("DELETE /machines/:id/shares/:userId", () => {
    it("removes the share, tells the daemon, and drops it from the listing", async () => {
      const adminToken = await authenticate(app, adminKp);
      const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
      const machine = await store.createMachine("pk-rev", "box", admin.id);
      const sharee = await store.createUser("pk-rev-sharee", "Bob");
      await store.upsertShare(machine.id, sharee.id, "observer");

      const pushed: { event: string; payload: unknown }[] = [];
      shareEvents.on("share", (payload) => pushed.push({ event: "share", payload }));
      shareEvents.on("share.revoked", (payload) => pushed.push({ event: "share.revoked", payload }));

      const removed = await app.inject({
        method: "DELETE", url: `/machines/${machine.id}/shares/${sharee.id}`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(removed.statusCode).toBe(200);
      expect(removed.json()).toEqual({ ok: true });
      expect(await store.findShare(machine.id, sharee.id)).toBeNull();
      expect(pushed).toEqual([
        { event: "share.revoked", payload: { machineId: machine.id, userId: sharee.id } },
      ]);

      const listed = await app.inject({
        method: "GET", url: `/machines/${machine.id}/shares`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(listed.json()).toEqual([]);
    });

    it("re-derives rather than revokes when workspace membership survives the share", async () => {
      const adminToken = await authenticate(app, adminKp);
      const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: admin.id });
      const machine = await store.createMachine("pk-rev-ws", "box", admin.id, workspace.id);
      const sharee = await store.createUser("pk-rev-ws-sharee", "Bob");
      await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: sharee.id, role: "member" });
      // The §C-8 downgrade: an `observer` share turning a workspace `member` into a `viewer`.
      await store.upsertShare(machine.id, sharee.id, "observer");

      const pushed: { event: string; payload: unknown }[] = [];
      shareEvents.on("share", (payload) => pushed.push({ event: "share", payload }));
      shareEvents.on("share.revoked", (payload) => pushed.push({ event: "share.revoked", payload }));

      expect((await app.inject({
        method: "DELETE", url: `/machines/${machine.id}/shares/${sharee.id}`,
        headers: { authorization: `Bearer ${adminToken}` },
      })).statusCode).toBe(200);

      // Undoing the downgrade must restore the workspace role, not remove access.
      expect(pushed).toEqual([{
        event: "share",
        payload: {
          machineId: machine.id, userId: sharee.id, role: "collaborator",
          publicKey: "pk-rev-ws-sharee", displayName: "Bob",
        },
      }]);
    });

    it("answers one indistinguishable 401 for every refusal", async () => {
      const adminToken = await authenticate(app, adminKp);
      const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
      const notOwned = await store.createMachine("pk-rev-other", "box", "someone-else");
      const sharee = await store.createUser("pk-rev-x", "Bob");
      await store.upsertShare(notOwned.id, sharee.id, "observer");
      const owned = await store.createMachine("pk-rev-owned", "box", admin.id);
      const machineToken = await auth.issueToken({ kind: "machine", id: owned.id });

      const refusals = await Promise.all([
        // a machine that does not exist...
        app.inject({
          method: "DELETE", url: `/machines/${randomUUID()}/shares/${sharee.id}`,
          headers: { authorization: `Bearer ${adminToken}` },
        }),
        // ...one that exists but is someone else's...
        app.inject({
          method: "DELETE", url: `/machines/${notOwned.id}/shares/${sharee.id}`,
          headers: { authorization: `Bearer ${adminToken}` },
        }),
        // ...one that is ours with no such share...
        app.inject({
          method: "DELETE", url: `/machines/${owned.id}/shares/${sharee.id}`,
          headers: { authorization: `Bearer ${adminToken}` },
        }),
        // ...and the machine principal, which is not a person and holds no shares.
        app.inject({
          method: "DELETE", url: `/machines/${owned.id}/shares/${sharee.id}`,
          headers: { authorization: `Bearer ${machineToken}` },
        }),
      ]);
      expect(refusals.map((res) => res.statusCode)).toEqual([401, 401, 401, 401]);
      expect(refusals.map((res) => res.json())).toEqual(Array(4).fill({ error: "unauthorized" }));
      // ...and nothing was deleted along the way.
      expect(await store.findShare(notOwned.id, sharee.id)).not.toBeNull();
    });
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

  it("lets a workspace member post their own machine key grant", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: admin.id });
    const machine = await store.createMachine("pk-target", "box", admin.id, workspace.id);
    const memberKp = nacl.sign.keyPair();
    const member = await store.createUser(b64(memberKp.publicKey), "Member");
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });
    const memberToken = await authenticate(app, memberKp);

    const grant = {
      scope: "session",
      machineId: machine.id,
      sessionId: "session-1",
      granteeUserId: member.id,
      boxedKey: "boxed",
      nonce: "nonce",
      senderPublicKey: "sender",
    };
    const res = await app.inject({
      method: "POST",
      url: `/machines/${machine.id}/key-grants`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: grant,
    });

    expect(res.statusCode).toBe(200);
    expect(await store.listKeyGrants(machine.id, member.id)).toEqual([grant]);
  });

  it("rejects key grant posts from non-members", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: admin.id });
    const machine = await store.createMachine("pk-target", "box", admin.id, workspace.id);
    const strangerKp = nacl.sign.keyPair();
    const stranger = await store.createUser(b64(strangerKp.publicKey), "Stranger");
    const strangerToken = await authenticate(app, strangerKp);

    const res = await app.inject({
      method: "POST",
      url: `/machines/${machine.id}/key-grants`,
      headers: { authorization: `Bearer ${strangerToken}` },
      payload: {
        scope: "session",
        machineId: machine.id,
        sessionId: "session-1",
        granteeUserId: stranger.id,
        boxedKey: "boxed",
        nonce: "nonce",
        senderPublicKey: "sender",
      },
    });

    expect(res.statusCode).toBe(401);
    expect(await store.listKeyGrants(machine.id, stranger.id)).toEqual([]);
  });

  /**
   * Issue #104 item 4 / authorization matrix §C-1. `/machines/:id/sessions` and
   * `/machines/:id/keys` do **not** share a ladder, and a comment on the first used to claim they
   * did. The difference is deliberate — a key grant is addressed to a *person*, so only that
   * person's own relationship to the machine can produce it, while a session id is not — but a
   * port written from the comment would unify them and either leak grants to workspace members or
   * hide sessions from them. This test is what makes the difference a decision instead of a
   * comment nobody can check.
   */
  it("admits a workspace admin to a machine's sessions and refuses them its key grants", async () => {
    const adminToken = await authenticate(app, adminKp);
    const owner = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const machine = await store.createMachine("pk-ladder", "box", owner.id, workspace.id);
    const managerKp = nacl.sign.keyPair();
    const manager = await store.createUser(b64(managerKp.publicKey), "Manager");
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: manager.id, role: "admin" });
    const managerToken = await authenticate(app, managerKp);

    // Neither the machine's owner nor an explicit sharee — only a manager of its workspace.
    const sessions = await app.inject({
      method: "GET", url: `/machines/${machine.id}/sessions`,
      headers: { authorization: `Bearer ${managerToken}` },
    });
    expect(sessions.statusCode).toBe(200);

    const keys = await app.inject({
      method: "GET", url: `/machines/${machine.id}/keys`,
      headers: { authorization: `Bearer ${managerToken}` },
    });
    expect(keys.statusCode).toBe(401);
  });

  /**
   * Issue #104 item 2 / authorization matrix §C-2. This route used to answer **404** for an unknown
   * machine and **403** for the three refusals below, which made it a machine-enumeration oracle:
   * with one valid user token a caller could probe ids, learn which exist, and learn which have a
   * workspace attached. Every sibling `/machines/:id/*` route answers a uniform 401 precisely so
   * that cannot happen.
   *
   * The property is that the answers are *indistinguishable*, not that the number is 401 — hence
   * one assertion over all of them, on the raw body rather than the parsed one, rather than four
   * separate status checks. The first three share a caller, which is what makes them an
   * enumeration surface; the fourth is the remaining refusal branch, included so no branch can
   * grow a distinguishing body unnoticed.
   *
   * What this cannot cover is timing: the branches do different amounts of database work before
   * refusing, as every route in this relay does. The status oracle was a single-request signal;
   * closing the timing one would mean constant-time authorization, which is a different
   * commitment and is not what issue #104 asked for.
   */
  it("answers key grant refusals so an unknown machine cannot be told from an unauthorised one", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: admin.id });
    const inWorkspace = await store.createMachine("pk-oracle-ws", "box", admin.id, workspace.id);
    const unattached = await store.createMachine("pk-oracle-free", "box", admin.id);
    const strangerKp = nacl.sign.keyPair();
    const stranger = await store.createUser(b64(strangerKp.publicKey), "Stranger");
    const strangerToken = await authenticate(app, strangerKp);
    const insiderKp = nacl.sign.keyPair();
    const insider = await store.createUser(b64(insiderKp.publicKey), "Insider");
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: insider.id, role: "member" });
    const insiderToken = await authenticate(app, insiderKp);
    const grantFor = (machineId: string, granteeUserId: string) => ({
      scope: "session" as const, machineId, sessionId: "session-1",
      granteeUserId, boxedKey: "boxed", nonce: "nonce", senderPublicKey: "sender",
    });
    const unknownId = randomUUID();

    const refusals = await Promise.all([
      // a machine id that does not exist...
      app.inject({
        method: "POST", url: `/machines/${unknownId}/key-grants`,
        headers: { authorization: `Bearer ${strangerToken}` }, payload: grantFor(unknownId, stranger.id),
      }),
      // ...one that exists but has no workspace...
      app.inject({
        method: "POST", url: `/machines/${unattached.id}/key-grants`,
        headers: { authorization: `Bearer ${strangerToken}` }, payload: grantFor(unattached.id, stranger.id),
      }),
      // ...one that exists, has a workspace, and the caller is not in it...
      app.inject({
        method: "POST", url: `/machines/${inWorkspace.id}/key-grants`,
        headers: { authorization: `Bearer ${strangerToken}` }, payload: grantFor(inWorkspace.id, stranger.id),
      }),
      // ...and the fourth branch: a member of the workspace posting for somebody else.
      app.inject({
        method: "POST", url: `/machines/${inWorkspace.id}/key-grants`,
        headers: { authorization: `Bearer ${insiderToken}` }, payload: grantFor(inWorkspace.id, stranger.id),
      }),
    ]);

    expect(refusals.map((res) => res.statusCode)).toEqual([401, 401, 401, 401]);
    expect(refusals.map((res) => res.body)).toEqual(Array(4).fill('{"error":"unauthorized"}'));
    expect(new Set(refusals.map((res) => res.headers["content-type"]))).toHaveProperty("size", 1);
    expect(await store.listKeyGrants(inWorkspace.id, stranger.id)).toEqual([]);
  });

  it("rejects key grant posts for a different grantee unless the caller is admin", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: admin.id });
    const machine = await store.createMachine("pk-target", "box", admin.id, workspace.id);
    const memberKp = nacl.sign.keyPair();
    const member = await store.createUser(b64(memberKp.publicKey), "Member");
    const other = await store.createUser("pk-other", "Other");
    await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });
    const memberToken = await authenticate(app, memberKp);

    const grant = {
      scope: "session",
      machineId: machine.id,
      sessionId: "session-1",
      granteeUserId: other.id,
      boxedKey: "boxed",
      nonce: "nonce",
      senderPublicKey: "sender",
    };
    const memberRes = await app.inject({
      method: "POST",
      url: `/machines/${machine.id}/key-grants`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: grant,
    });

    expect(memberRes.statusCode).toBe(401);
    expect(await store.listKeyGrants(machine.id, other.id)).toEqual([]);

    const adminRes = await app.inject({
      method: "POST",
      url: `/machines/${machine.id}/key-grants`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: grant,
    });

    expect(adminRes.statusCode).toBe(200);
    expect(await store.listKeyGrants(machine.id, other.id)).toEqual([grant]);
  });

  /**
   * §10.1 — what a caller sees when this relay is no longer the writer of the identity tables.
   *
   * The store refuses, and the refusal has to reach the client as something that is true: not a
   * 4xx blaming a request that was fine, and not a 500 claiming something broke. See the error
   * handler in app.ts for why the archive plane's 409 does not transfer here.
   */
  describe("the writer generation fence", () => {
    beforeEach(() => {
      store.createUserWithPassword = async () => {
        throw new WriterGenerationRefused(
          "claimed generation 1 as 'cadre-relay', database holds generation 2 held by 'cadre-api'",
        );
      };
    });

    it("answers 503 with a retry hint rather than blaming the caller", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/auth/register",
        payload: { email: "fenced@e.co", password: "correct horse battery staple", displayName: "F" },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: "not the writer for these tables", code: "writer_generation_fenced" });
      // The client's next attempt is routed to cadre-api, which by then holds the generation.
      expect(res.headers["retry-after"]).toBe("1");
      // Not the verdict, not the generations, not the schema: an operator reads those from the
      // relay's log, and a prober must not be able to map table-group ownership from outside.
      expect(JSON.stringify(res.json())).not.toContain("cadre-api");
    });

    it("leaves every other failure to Fastify's default handler", async () => {
      // The handler is a filter, not a rewrite: a route that throws something else must answer
      // exactly as it did before this hook existed.
      store.createUserWithPassword = async () => {
        throw new Error("boom");
      };
      const res = await app.inject({
        method: "POST",
        url: "/auth/register",
        payload: { email: "boom@e.co", password: "correct horse battery staple", displayName: "B" },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ statusCode: 500, error: "Internal Server Error" });
    });
  });
});
