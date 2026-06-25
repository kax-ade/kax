import { describe, expect, it } from "vitest";
import type { KeyGrant } from "@cadre/protocol";
import { InMemoryRelayStore, type RelayStore } from "./store.js";

export function runStoreSuite(makeStore: () => Promise<RelayStore>): void {
  describe("RelayStore account methods", () => {
    it("creates a password user and finds it by email", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({
        email: "a@b.co",
        passwordHash: "hash",
        displayName: "A",
        publicKey: "pk-user",
      });
      expect(user).toMatchObject({ email: "a@b.co", passwordHash: "hash", displayName: "A", publicKey: "pk-user" });
      expect(user.createdAt).toEqual(expect.any(Number));
      expect(await store.findUserByEmail("a@b.co")).toMatchObject({ id: user.id, email: "a@b.co" });
      expect(await store.findUserByEmail("missing")).toBeNull();
    });

    it("sets user email verification time", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({
        email: "a@b.co",
        passwordHash: "hash",
        displayName: "A",
        publicKey: "pk-user",
      });
      const verifiedAt = Date.now();
      expect(await store.setUserEmailVerified(user.id, verifiedAt)).toMatchObject({ id: user.id, emailVerifiedAt: verifiedAt });
      expect(await store.setUserEmailVerified("missing", verifiedAt)).toBeNull();
    });

    it("creates, finds, and revokes devices", async () => {
      const store = await makeStore();
      const device = await store.createDevice({
        userId: "u-1",
        publicKey: "pk-dev",
        kind: "desktop",
        name: "Lap",
      });
      expect(await store.findDeviceByPublicKey("pk-dev")).toMatchObject({ id: device.id, userId: "u-1" });
      expect(await store.findDeviceByPublicKey("missing")).toBeNull();
      const revokedAt = Date.now();
      expect(await store.revokeDevice(device.id, revokedAt)).toMatchObject({ id: device.id, revokedAt });
      expect(await store.findDeviceByPublicKey("pk-dev")).toBeNull();
      expect(await store.revokeDevice("missing", revokedAt)).toBeNull();
    });

    it("lists devices scoped to a user", async () => {
      const store = await makeStore();
      await store.createDevice({ userId: "u-1", publicKey: "pk-1", kind: "cli", name: "CLI" });
      await store.createDevice({ userId: "u-1", publicKey: "pk-2", kind: "desktop", name: "Desk" });
      await store.createDevice({ userId: "u-2", publicKey: "pk-3", kind: "web", name: "Web" });
      const devices = await store.listDevices("u-1");
      expect(devices).toHaveLength(2);
      expect(devices.map((d) => d.publicKey).sort()).toEqual(["pk-1", "pk-2"]);
      expect(await store.listDevices("missing")).toEqual([]);
    });

    it("creates and consumes email verifications once", async () => {
      const store = await makeStore();
      const now = Date.now();
      await store.createEmailVerification({ tokenHash: "tok", userId: "u-1", expiresAt: now + 60_000 });
      expect(await store.consumeEmailVerification("tok", now)).toMatchObject({ tokenHash: "tok", consumedAt: now });
      expect(await store.consumeEmailVerification("tok", now + 1)).toBeNull();
      await store.createEmailVerification({ tokenHash: "expired", userId: "u-1", expiresAt: now - 1 });
      expect(await store.consumeEmailVerification("expired", now)).toBeNull();
      expect(await store.consumeEmailVerification("missing", now)).toBeNull();
    });

    it("creates, finds, and revokes refresh tokens", async () => {
      const store = await makeStore();
      const token = await store.createRefreshToken({
        tokenHash: "refresh",
        userId: "u-1",
        deviceId: "d-1",
        expiresAt: Date.now() + 60_000,
      });
      expect(token.createdAt).toEqual(expect.any(Number));
      expect(await store.findRefreshToken("refresh")).toMatchObject({ tokenHash: "refresh", userId: "u-1", deviceId: "d-1" });
      expect(await store.findRefreshToken("missing")).toBeNull();
      const revokedAt = Date.now();
      expect(await store.revokeRefreshToken("refresh", revokedAt)).toMatchObject({ tokenHash: "refresh", revokedAt });
      expect(await store.revokeRefreshToken("missing", revokedAt)).toBeNull();
    });
  });
}

runStoreSuite(async () => new InMemoryRelayStore());

describe("InMemoryRelayStore", () => {
  it("bootstraps the first admin exactly once", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    expect(admin!.isAdmin).toBe(true);
    expect(await store.bootstrapAdmin("pk-other", "Other")).toBeNull();
    expect(await store.findUserByPublicKey("pk-other")).toBeNull();
  });

  it("creates, consumes, and expires invites", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const invite = await store.createInvite("user", admin!.id, Date.now() + 60_000);
    expect(await store.consumeInvite(invite.code, "machine", Date.now())).toBeNull();
    expect(await store.consumeInvite(invite.code, "user", Date.now())).toBeTruthy();
    expect(await store.consumeInvite(invite.code, "user", Date.now())).toBeNull();
    const stale = await store.createInvite("machine", admin!.id, Date.now() - 1);
    expect(await store.consumeInvite(stale.code, "machine", Date.now())).toBeNull();
  });

  it("upserts sessions idempotently and scopes them to machines", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const machine = await store.createMachine("pk-m", "dev-box", admin!.id);
    const session = {
      sessionId: "s-1", machineId: machine.id, class: "app-managed" as const,
      status: "running" as const, encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    };
    await store.upsertSession(session);
    await store.upsertSession({ ...session, status: "ended" });
    const sessions = await store.listSessions(machine.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.status).toBe("ended");
    await store.removeSession("s-1");
    expect(await store.listSessions(machine.id)).toHaveLength(0);
  });

  it("lists users", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    await store.createUser("pk-u2", "Member");
    const users = await store.listUsers();
    expect(users.map((u) => u.displayName).sort()).toEqual(["Admin", "Member"]);
    expect(users.find((u) => u.id === admin!.id)?.isAdmin).toBe(true);
  });

  it("upserts, finds, and lists machine shares", async () => {
    const store = new InMemoryRelayStore();
    const created = await store.upsertShare("m-1", "u-2", "collaborator");
    expect(created).toMatchObject({ machineId: "m-1", userId: "u-2", role: "collaborator" });
    const updated = await store.upsertShare("m-1", "u-2", "observer"); // re-share updates role
    expect(updated.role).toBe("observer");
    expect(updated.createdAt).toBe(created.createdAt); // re-share preserves createdAt
    expect(await store.listShares("m-1")).toHaveLength(1);
    expect(await store.findShare("m-1", "u-2")).toMatchObject({ role: "observer" });
    expect(await store.findShare("m-1", "u-9")).toBeNull();
    expect(await store.listShares("m-9")).toEqual([]);
  });
});

describe("InMemoryRelayStore key grants + lookups", () => {
  const grant = (over: Partial<KeyGrant> = {}): KeyGrant => ({
    scope: "session", machineId: "m-1", sessionId: "s-1", granteeUserId: "u-1",
    boxedKey: "bk", nonce: "n", senderPublicKey: "mpk", ...over,
  });

  it("upserts grants idempotently keyed by (machine, scope, session, grantee)", async () => {
    const store = new InMemoryRelayStore();
    await store.upsertKeyGrant(grant());
    await store.upsertKeyGrant(grant({ boxedKey: "bk-2" })); // same key tuple -> replace
    await store.upsertKeyGrant(grant({ scope: "machine", sessionId: undefined, boxedKey: "bk-m" }));
    await store.upsertKeyGrant(grant({ granteeUserId: "u-2" })); // other grantee -> invisible to u-1
    const grants = await store.listKeyGrants("m-1", "u-1");
    expect(grants).toHaveLength(2);
    expect(grants.find((g) => g.scope === "session")?.boxedKey).toBe("bk-2");
    expect(grants.find((g) => g.scope === "machine")?.boxedKey).toBe("bk-m");
    expect(await store.listKeyGrants("m-1", "u-3")).toEqual([]);
  });

  it("finds machines, users, and sessions by id", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    const machine = await store.createMachine("pk-m", "dev-box", admin!.id);
    expect((await store.findMachine(machine.id))?.ownerUserId).toBe(admin!.id);
    expect(await store.findMachine("nope")).toBeNull();
    expect((await store.findUserById(admin!.id))?.publicKey).toBe("pk-admin");
    expect(await store.findUserById("nope")).toBeNull();
    const session = {
      sessionId: "s-1", machineId: machine.id, class: "app-managed" as const,
      status: "running" as const, encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    };
    await store.upsertSession(session);
    expect(await store.findSession("s-1")).toEqual(session);
    expect(await store.findSession("nope")).toBeNull();
  });
});
