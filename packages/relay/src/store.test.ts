import { readFileSync } from "node:fs";
import { resolveTestDatabase } from "./test-database.js";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { KeyGrant } from "@cadre/protocol";
import { InMemoryRelayStore, type RelayStore } from "./store.js";
import { PrismaRelayStore } from "./store-prisma.js";

export function runStoreSuite(makeStore: () => Promise<RelayStore>): void {
  describe("RelayStore account methods", () => {
    it("creates a password user and finds it by email", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({
        email: "a@b.co",
        passwordHash: "hash",
        displayName: "A",
      });
      expect(user).toMatchObject({ email: "a@b.co", passwordHash: "hash", displayName: "A" });
      expect(user.publicKey).toBeUndefined();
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
      });
      const verifiedAt = Date.now();
      expect(await store.setUserEmailVerified(user.id, verifiedAt)).toMatchObject({ id: user.id, emailVerifiedAt: verifiedAt });
      expect(await store.setUserEmailVerified("missing", verifiedAt)).toBeNull();
    });

    it("creates, finds, and revokes devices", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({
        email: "a@b.co",
        passwordHash: "hash",
        displayName: "A",
      });
      const device = await store.createDevice({
        userId: user.id,
        publicKey: "pk-dev",
        kind: "desktop",
        name: "Lap",
      });
      expect(await store.findDeviceByPublicKey("pk-dev")).toMatchObject({ id: device.id, userId: user.id });
      expect(await store.findDeviceByPublicKey("missing")).toBeNull();
      const revokedAt = Date.now();
      expect(await store.revokeDevice(device.id, revokedAt)).toMatchObject({ id: device.id, revokedAt });
      expect(await store.findDeviceByPublicKey("pk-dev")).toBeNull();
      expect(await store.revokeDevice("missing", revokedAt)).toBeNull();
    });

    it("lists devices scoped to a user", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({
        email: "a@b.co",
        passwordHash: "hash",
        displayName: "A",
      });
      const other = await store.createUserWithPassword({
        email: "c@d.co",
        passwordHash: "hash",
        displayName: "C",
      });
      await store.createDevice({ userId: user.id, publicKey: "pk-1", kind: "cli", name: "CLI" });
      await store.createDevice({ userId: user.id, publicKey: "pk-2", kind: "desktop", name: "Desk" });
      await store.createDevice({ userId: other.id, publicKey: "pk-3", kind: "web", name: "Web" });
      const devices = await store.listDevices(user.id);
      expect(devices).toHaveLength(2);
      expect(devices.map((d) => d.publicKey).sort()).toEqual(["pk-1", "pk-2"]);
      expect(await store.listDevices("missing")).toEqual([]);
    });

    it("sets and gets a user recovery key", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({ email: "r@e.co", passwordHash: "h", displayName: "R" });
      expect(await store.getUserRecoveryKey(user.id)).toBeNull();
      const updated = await store.setUserRecoveryKey({ userId: user.id, recoveryPublicKey: "UPK", recoveryCodeWrap: '{"salt":"s","nonce":"n","ciphertext":"c"}' });
      expect(updated).toMatchObject({ id: user.id });
      expect(await store.getUserRecoveryKey(user.id)).toEqual({ recoveryPublicKey: "UPK", recoveryCodeWrap: '{"salt":"s","nonce":"n","ciphertext":"c"}' });
      expect(await store.setUserRecoveryKey({ userId: "missing", recoveryPublicKey: "x", recoveryCodeWrap: "y" })).toBeNull();
    });

    it("upserts, finds, and lists per-device recovery wraps", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({ email: "w@e.co", passwordHash: "h", displayName: "W" });
      const d1 = await store.createDevice({ userId: user.id, publicKey: "pk1", kind: "desktop", name: "D1" });
      const d2 = await store.createDevice({ userId: user.id, publicKey: "pk2", kind: "cli", name: "D2" });
      await store.upsertUserRecoveryWrap({ userId: user.id, deviceId: d1.id, boxed: "b1", nonce: "n1", senderPublicKey: "s1" });
      await store.upsertUserRecoveryWrap({ userId: user.id, deviceId: d2.id, boxed: "b2", nonce: "n2", senderPublicKey: "s2" });
      expect(await store.findUserRecoveryWrap(user.id, d1.id)).toMatchObject({ deviceId: d1.id, boxed: "b1" });
      expect(await store.findUserRecoveryWrap(user.id, "missing")).toBeNull();
      // upsert overwrites
      await store.upsertUserRecoveryWrap({ userId: user.id, deviceId: d1.id, boxed: "b1b", nonce: "n1b", senderPublicKey: "s1b" });
      expect(await store.findUserRecoveryWrap(user.id, d1.id)).toMatchObject({ boxed: "b1b" });
      expect((await store.listUserRecoveryWraps(user.id)).map((r) => r.deviceId).sort()).toEqual([d1.id, d2.id].sort());
    });

    it("creates, replaces, finds, lists, and deletes guardian recovery shares", async () => {
      const store = await makeStore();
      const first = await store.createRecoveryShare({
        userId: "u-guardian",
        guardianDeviceId: "d-1",
        threshold: 2,
        totalShares: 3,
        sealedShare: "share-1",
        nonce: "nonce-1",
        senderPublicKey: "sender-1",
      });
      await store.createRecoveryShare({
        userId: "u-guardian",
        guardianDeviceId: "d-2",
        threshold: 2,
        totalShares: 3,
        sealedShare: "share-2",
        nonce: "nonce-2",
        senderPublicKey: "sender-2",
      });
      await store.createRecoveryShare({
        userId: "other",
        guardianDeviceId: "d-3",
        threshold: 2,
        totalShares: 3,
        sealedShare: "share-3",
        nonce: "nonce-3",
        senderPublicKey: "sender-3",
      });

      expect(first.createdAt).toEqual(expect.any(Number));
      expect(await store.listRecoveryShares("u-guardian")).toHaveLength(2);
      expect(await store.findRecoveryShareForDevice("u-guardian", "d-1")).toMatchObject({ sealedShare: "share-1" });
      expect(await store.findRecoveryShareForDevice("u-guardian", "missing")).toBeNull();
      expect(await store.deleteRecoveryShare(first.id)).toBe(true);
      expect(await store.deleteRecoveryShare(first.id)).toBe(false);
      expect(await store.listRecoveryShares("u-guardian")).toHaveLength(1);

      const replaced = await store.replaceRecoveryShares("u-guardian", [
        {
          guardianDeviceId: "d-4",
          threshold: 3,
          totalShares: 5,
          sealedShare: "share-4",
          nonce: "nonce-4",
          senderPublicKey: "sender-4",
        },
        {
          guardianDeviceId: "d-5",
          threshold: 3,
          totalShares: 5,
          sealedShare: "share-5",
          nonce: "nonce-5",
          senderPublicKey: "sender-5",
        },
      ]);
      expect(replaced.map((share) => share.guardianDeviceId)).toEqual(["d-4", "d-5"]);
      expect((await store.listRecoveryShares("u-guardian")).map((share) => share.guardianDeviceId)).toEqual(["d-4", "d-5"]);
      expect(await store.listRecoveryShares("other")).toHaveLength(1);
    });

    it("creates and consumes email verifications once", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({
        email: "a@b.co",
        passwordHash: "hash",
        displayName: "A",
      });
      const now = Date.now();
      await store.createEmailVerification({ tokenHash: "tok", userId: user.id, expiresAt: now + 60_000 });
      expect(await store.consumeEmailVerification("tok", now)).toMatchObject({ tokenHash: "tok", consumedAt: now });
      expect(await store.consumeEmailVerification("tok", now + 1)).toBeNull();
      await store.createEmailVerification({ tokenHash: "expired", userId: user.id, expiresAt: now - 1 });
      expect(await store.consumeEmailVerification("expired", now)).toBeNull();
      expect(await store.consumeEmailVerification("missing", now)).toBeNull();
    });

    it("creates, finds, and revokes refresh tokens", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({
        email: "a@b.co",
        passwordHash: "hash",
        displayName: "A",
      });
      const token = await store.createRefreshToken({
        tokenHash: "refresh",
        userId: user.id,
        deviceId: "d-1",
        expiresAt: Date.now() + 60_000,
      });
      expect(token.createdAt).toEqual(expect.any(Number));
      expect(await store.findRefreshToken("refresh")).toMatchObject({ tokenHash: "refresh", userId: user.id, deviceId: "d-1" });
      expect(await store.findRefreshToken("missing")).toBeNull();
      const revokedAt = Date.now();
      expect(await store.revokeRefreshToken("refresh", revokedAt)).toMatchObject({ tokenHash: "refresh", revokedAt });
      expect(await store.revokeRefreshToken("missing", revokedAt)).toBeNull();
    });

    it("revokes a refresh token at most once", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({
        email: "a@b.co",
        passwordHash: "hash",
        displayName: "A",
      });
      await store.createRefreshToken({ tokenHash: "refresh", userId: user.id, expiresAt: Date.now() + 60_000 });

      const first = await store.revokeRefreshToken("refresh", 1_000);
      expect(first).toMatchObject({ tokenHash: "refresh", revokedAt: 1_000 });
      // The second redemption must lose: a non-null answer here is the caller's
      // licence to mint a fresh token pair from a token that is already spent.
      expect(await store.revokeRefreshToken("refresh", 2_000)).toBeNull();
      // ...and the losing revoke must not restamp the winner's timestamp.
      expect(await store.findRefreshToken("refresh")).toMatchObject({ revokedAt: 1_000 });
    });
  });

  describe("RelayStore share methods", () => {
    /**
     * `listSharesForUser` is the grantee-side read the registry fan-out scoping added, and it is on
     * every socket's connect path — so it is asserted against **both** implementations here rather
     * than only the in-memory one. `Share`'s primary key is `(machineId, userId)`, so the Prisma
     * side needs its own `userId` index; a `findMany` that quietly returned the wrong rows would
     * either leak a machine or blind a legitimate sharee.
     */
    it("lists the machines shared with one user, and nothing else", async () => {
      const store = await makeStore();
      await store.upsertShare("m-1", "u-1", "collaborator");
      await store.upsertShare("m-2", "u-1", "observer");
      await store.upsertShare("m-1", "u-2", "observer");

      expect((await store.listSharesForUser("u-1")).map((share) => share.machineId).sort())
        .toEqual(["m-1", "m-2"]);
      expect(await store.listSharesForUser("u-2")).toMatchObject([{ machineId: "m-1", role: "observer" }]);
      expect(await store.listSharesForUser("u-nobody")).toEqual([]);
    });
  });

  describe("RelayStore workspace methods", () => {
    it("creates a workspace with owner membership and lists it for the owner", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      expect(workspace).toMatchObject({ name: "Core" });
      expect(workspace.createdAt).toEqual(expect.any(Number));
      expect(await store.findWorkspace(workspace.id)).toMatchObject({ id: workspace.id, name: "Core" });
      expect(await store.findWorkspace("missing")).toBeNull();
      expect(await store.findWorkspaceMember(workspace.id, owner.id)).toMatchObject({
        workspaceId: workspace.id,
        userId: owner.id,
        role: "owner",
      });
      expect(await store.listWorkspacesForUser(owner.id)).toEqual([
        { workspace, role: "owner" },
      ]);
      expect(await store.renameWorkspace(workspace.id, "Renamed")).toMatchObject({ id: workspace.id, name: "Renamed" });
      expect(await store.renameWorkspace("missing", "Nope")).toBeNull();
      expect(await store.deleteWorkspace("missing")).toBe(false);
      expect(await store.deleteWorkspace(workspace.id)).toBe(true);
      expect(await store.findWorkspace(workspace.id)).toBeNull();
      expect(await store.listWorkspacesForUser(owner.id)).toEqual([]);
    });

    it("adds, finds, lists, and removes workspace members", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const member = await store.createUser("pk-member", "Member");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const row = await store.upsertWorkspaceMember({
        workspaceId: workspace.id,
        userId: member.id,
        role: "member",
      });
      expect(row).toMatchObject({ workspaceId: workspace.id, userId: member.id, role: "member" });
      expect(row.createdAt).toEqual(expect.any(Number));
      expect(await store.findWorkspaceMember(workspace.id, member.id)).toMatchObject({ role: "member" });
      expect(await store.listWorkspaceMembers(workspace.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ userId: owner.id, role: "owner" }),
        expect.objectContaining({ userId: member.id, role: "member" }),
      ]));
      expect(await store.removeWorkspaceMember(workspace.id, member.id)).toBe(true);
      expect(await store.removeWorkspaceMember(workspace.id, member.id)).toBe(false);
      expect(await store.findWorkspaceMember(workspace.id, member.id)).toBeNull();
    });

    it("creates workspace projects and manages project members", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const member = await store.createUser("pk-member", "Member");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const project = await store.createWorkspaceProject({ workspaceId: workspace.id, name: "App" });
      expect(project).toMatchObject({ workspaceId: workspace.id, name: "App" });
      expect(project.createdAt).toEqual(expect.any(Number));
      expect(await store.findWorkspaceProject(project.id)).toMatchObject({ id: project.id, name: "App" });
      expect(await store.findWorkspaceProject("missing")).toBeNull();
      expect(await store.listWorkspaceProjects(workspace.id)).toEqual([project]);

      const projectMember = await store.upsertProjectMember({
        projectId: project.id,
        userId: member.id,
        role: "admin",
      });
      expect(projectMember).toEqual({ projectId: project.id, userId: member.id, role: "admin" });
      expect(await store.findProjectMember(project.id, member.id)).toEqual(projectMember);
      expect(await store.listProjectMembers(project.id)).toEqual([projectMember]);
      expect(await store.removeProjectMember(project.id, member.id)).toBe(true);
      expect(await store.removeProjectMember(project.id, member.id)).toBe(false);
      expect(await store.findProjectMember(project.id, member.id)).toBeNull();
      expect(await store.deleteWorkspaceProject("missing")).toBe(false);
      expect(await store.deleteWorkspaceProject(project.id)).toBe(true);
      expect(await store.findWorkspaceProject(project.id)).toBeNull();
    });

    it("creates and consumes workspace invites once and rejects expired invites", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const invited = await store.createUser("pk-invited", "Invited");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const now = Date.now();
      const invite = await store.createWorkspaceInvite({
        workspaceId: workspace.id,
        role: "viewer",
        createdByUserId: owner.id,
        expiresAt: now + 60_000,
      });
      expect(invite).toMatchObject({
        workspaceId: workspace.id,
        role: "viewer",
        createdByUserId: owner.id,
        expiresAt: now + 60_000,
      });
      expect(invite.createdAt).toEqual(expect.any(Number));
      expect(await store.consumeWorkspaceInvite(invite.code, invited.id, now)).toMatchObject({
        code: invite.code,
        usedByUserId: invited.id,
      });
      expect(await store.findWorkspaceMember(workspace.id, invited.id)).toMatchObject({ role: "viewer" });
      expect(await store.consumeWorkspaceInvite(invite.code, invited.id, now + 1)).toBeNull();

      const expired = await store.createWorkspaceInvite({
        workspaceId: workspace.id,
        role: "member",
        createdByUserId: owner.id,
        expiresAt: now - 1,
      });
      expect(await store.consumeWorkspaceInvite(expired.code, invited.id, now)).toBeNull();
    });

    it("sets machine workspace and lists machines in a workspace", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const machine = await store.createMachine("pk-machine", "dev-box", owner.id);
      expect(machine.workspaceId).toBeUndefined();
      expect(await store.setMachineWorkspace(machine.id, workspace.id)).toMatchObject({
        id: machine.id,
        workspaceId: workspace.id,
      });
      const directMachine = await store.createMachine("pk-machine-2", "dev-box-2", owner.id, workspace.id);
      expect(directMachine.workspaceId).toBe(workspace.id);
      expect(await store.setMachineWorkspace("missing", workspace.id)).toBeNull();
      expect(await store.listMachinesInWorkspace(workspace.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: machine.id, workspaceId: workspace.id }),
        expect.objectContaining({ id: directMachine.id, workspaceId: workspace.id }),
      ]));
      expect(await store.listMachinesInWorkspace("missing")).toEqual([]);
    });
  });

  describe("RelayStore auth-key methods", () => {
    it("creates and looks up auth keys by hash", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const expiresAt = Date.now() + 60_000;
      const authKey = await store.createAuthKey({
        tokenHash: "hash-1",
        workspaceId: workspace.id,
        createdByUserId: owner.id,
        role: "member",
        name: "Laptop setup",
        maxUses: 1,
        expiresAt,
      });
      expect(authKey).toMatchObject({
        tokenHash: "hash-1",
        workspaceId: workspace.id,
        createdByUserId: owner.id,
        role: "member",
        name: "Laptop setup",
        maxUses: 1,
        uses: 0,
        expiresAt,
      });
      expect(authKey.createdAt).toEqual(expect.any(Number));
      expect(await store.findAuthKeyByHash("hash-1")).toMatchObject({ id: authKey.id });
      expect(await store.findAuthKeyByHash("missing")).toBeNull();
    });

    it("increments a single-use auth key once and rejects overflow", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const authKey = await store.createAuthKey({
        tokenHash: "hash-1",
        workspaceId: workspace.id,
        createdByUserId: owner.id,
        role: "member",
        name: "One shot",
        maxUses: 1,
        expiresAt: Date.now() + 60_000,
      });
      expect(await store.incrementAuthKeyUses(authKey.id)).toMatchObject({ id: authKey.id, uses: 1 });
      expect(await store.incrementAuthKeyUses(authKey.id)).toBeNull();
      expect(await store.findAuthKeyByHash("hash-1")).toMatchObject({ id: authKey.id, uses: 1 });
    });

    it("allows unlimited auth-key use when maxUses is zero", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const authKey = await store.createAuthKey({
        tokenHash: "hash-1",
        workspaceId: workspace.id,
        createdByUserId: owner.id,
        role: "member",
        name: "Unlimited",
        maxUses: 0,
        expiresAt: Date.now() + 60_000,
      });
      for (let i = 1; i <= 5; i += 1) {
        expect(await store.incrementAuthKeyUses(authKey.id)).toMatchObject({ id: authKey.id, uses: i });
      }
    });

    it("rejects incrementing expired auth keys", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const authKey = await store.createAuthKey({
        tokenHash: "hash-1",
        workspaceId: workspace.id,
        createdByUserId: owner.id,
        role: "member",
        name: "Expired",
        maxUses: 1,
        expiresAt: Date.now() - 1,
      });
      expect(await store.incrementAuthKeyUses(authKey.id)).toBeNull();
      expect(await store.findAuthKeyByHash("hash-1")).toMatchObject({ id: authKey.id, uses: 0 });
    });

    it("rejects incrementing revoked auth keys", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const authKey = await store.createAuthKey({
        tokenHash: "hash-1",
        workspaceId: workspace.id,
        createdByUserId: owner.id,
        role: "member",
        name: "Revoked",
        maxUses: 1,
        expiresAt: Date.now() + 60_000,
      });
      const revokedAt = Date.now();
      expect(await store.revokeAuthKey(authKey.id, revokedAt)).toMatchObject({ id: authKey.id, revokedAt });
      expect(await store.revokeAuthKey("missing", revokedAt)).toBeNull();
      expect(await store.incrementAuthKeyUses(authKey.id)).toBeNull();
    });

    it("lists auth keys scoped to a workspace", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const otherWorkspace = await store.createWorkspace({ name: "Other", ownerUserId: owner.id });
      await store.createAuthKey({
        tokenHash: "hash-1",
        workspaceId: workspace.id,
        createdByUserId: owner.id,
        role: "member",
        name: "First",
        maxUses: 1,
        expiresAt: Date.now() + 60_000,
      });
      await store.createAuthKey({
        tokenHash: "hash-2",
        workspaceId: workspace.id,
        createdByUserId: owner.id,
        role: "viewer",
        name: "Second",
        maxUses: 1,
        expiresAt: Date.now() + 60_000,
      });
      await store.createAuthKey({
        tokenHash: "hash-3",
        workspaceId: otherWorkspace.id,
        createdByUserId: owner.id,
        role: "member",
        name: "Other",
        maxUses: 1,
        expiresAt: Date.now() + 60_000,
      });
      const keys = await store.listAuthKeys(workspace.id);
      expect(keys.map((key) => key.name).sort()).toEqual(["First", "Second"]);
      expect(await store.listAuthKeys("missing")).toEqual([]);
    });
  });

  describe("RelayStore checkout methods", () => {
    it("creates, finds, and lists checkouts for a project", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner-checkout-1", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const project = await store.createWorkspaceProject({ workspaceId: workspace.id, name: "App" });
      const machine = await store.createMachine("pk-machine-checkout-1", "dev-box", owner.id, workspace.id);
      const checkout = await store.createCheckout({
        projectId: project.id,
        machineId: machine.id,
        path: "/repo/app",
        daemonProjectId: "daemon-project-1",
      });

      expect(checkout).toMatchObject({
        projectId: project.id,
        machineId: machine.id,
        path: "/repo/app",
        daemonProjectId: "daemon-project-1",
      });
      expect(checkout.createdAt).toEqual(expect.any(Number));
      expect(await store.findCheckout(checkout.id)).toEqual(checkout);
      expect(await store.findCheckout("missing")).toBeNull();
      expect(await store.listCheckoutsForProject(project.id)).toEqual([checkout]);
      expect(await store.listCheckoutsForProject("missing")).toEqual([]);
    });

    it("sets checkout daemon project ids", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner-checkout-2", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const project = await store.createWorkspaceProject({ workspaceId: workspace.id, name: "App" });
      const machine = await store.createMachine("pk-machine-checkout-2", "dev-box", owner.id, workspace.id);
      const checkout = await store.createCheckout({
        projectId: project.id,
        machineId: machine.id,
        path: "/repo/app",
      });

      expect(checkout.daemonProjectId).toBeUndefined();
      expect(await store.setCheckoutDaemonProjectId(checkout.id, "daemon-project-2")).toMatchObject({
        id: checkout.id,
        daemonProjectId: "daemon-project-2",
      });
      expect(await store.findCheckout(checkout.id)).toMatchObject({ daemonProjectId: "daemon-project-2" });
      expect(await store.setCheckoutDaemonProjectId("missing", "daemon-project-x")).toBeNull();
    });

    it("deletes checkouts and returns the removed row", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner-checkout-3", "Owner");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      const project = await store.createWorkspaceProject({ workspaceId: workspace.id, name: "App" });
      const machine = await store.createMachine("pk-machine-checkout-3", "dev-box", owner.id, workspace.id);
      const checkout = await store.createCheckout({
        projectId: project.id,
        machineId: machine.id,
        path: "/repo/app",
      });

      expect(await store.deleteCheckout(checkout.id)).toEqual(checkout);
      expect(await store.findCheckout(checkout.id)).toBeNull();
      expect(await store.listCheckoutsForProject(project.id)).toEqual([]);
      expect(await store.deleteCheckout(checkout.id)).toBeNull();
    });

    it("lists checkouts for projects in workspaces where the user is a member", async () => {
      const store = await makeStore();
      const owner = await store.createUser("pk-owner-checkout-4", "Owner");
      const member = await store.createUser("pk-member-checkout-4", "Member");
      const outsider = await store.createUser("pk-outsider-checkout-4", "Outsider");
      const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      await store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "viewer" });
      const project = await store.createWorkspaceProject({ workspaceId: workspace.id, name: "App" });
      const machine = await store.createMachine("pk-machine-checkout-4", "dev-box", owner.id, workspace.id);
      const visible = await store.createCheckout({
        projectId: project.id,
        machineId: machine.id,
        path: "/repo/app",
      });

      const otherWorkspace = await store.createWorkspace({ name: "Other", ownerUserId: owner.id });
      const otherProject = await store.createWorkspaceProject({ workspaceId: otherWorkspace.id, name: "OtherApp" });
      const otherMachine = await store.createMachine("pk-machine-checkout-4-other", "other-box", owner.id, otherWorkspace.id);
      await store.createCheckout({
        projectId: otherProject.id,
        machineId: otherMachine.id,
        path: "/repo/other",
      });

      expect(await store.listCheckoutsForUser(member.id)).toEqual([{
        checkout: visible,
        projectName: "App",
        workspaceId: workspace.id,
      }]);
      expect(await store.listCheckoutsForUser(outsider.id)).toEqual([]);
    });
  });

  describe("RelayStore device-auth methods", () => {
    it("creates and looks up device auth requests", async () => {
      const store = await makeStore();
      const expiresAt = Date.now() + 60_000;
      const request = await store.createDeviceAuthRequest({
        deviceCodeHash: "device-hash-1",
        userCode: "ABCD-EFGH",
        deviceKind: "desktop",
        devicePublicKey: "device-pk",
        expiresAt,
      });
      expect(request).toMatchObject({
        deviceCodeHash: "device-hash-1",
        userCode: "ABCD-EFGH",
        status: "pending",
        deviceKind: "desktop",
        devicePublicKey: "device-pk",
        expiresAt,
      });
      expect(request.createdAt).toEqual(expect.any(Number));
      expect(await store.findDeviceAuthRequestByUserCode("ABCD-EFGH")).toMatchObject({ id: request.id });
      expect(await store.findDeviceAuthRequestByCodeHash("device-hash-1")).toMatchObject({ id: request.id });
      expect(await store.findDeviceAuthRequestByUserCode("missing")).toBeNull();
      expect(await store.findDeviceAuthRequestByCodeHash("missing")).toBeNull();
    });

    it("approves and consumes device auth requests", async () => {
      const store = await makeStore();
      const now = Date.now();
      const request = await store.createDeviceAuthRequest({
        deviceCodeHash: "device-hash-1",
        userCode: "ABCD-EFGH",
        deviceKind: "cli",
        expiresAt: now + 60_000,
      });
      expect(await store.approveDeviceAuthRequest(request.id, "u-1", now)).toMatchObject({
        id: request.id,
        status: "approved",
        userId: "u-1",
      });
      expect(await store.consumeDeviceAuthRequest(request.id, now + 1)).toMatchObject({
        id: request.id,
        status: "consumed",
        userId: "u-1",
      });
      expect(await store.consumeDeviceAuthRequest(request.id, now + 2)).toBeNull();
    });

    it("returns null for double-approve and expired approve", async () => {
      const store = await makeStore();
      const now = Date.now();
      const request = await store.createDeviceAuthRequest({
        deviceCodeHash: "device-hash-1",
        userCode: "ABCD-EFGH",
        deviceKind: "desktop",
        expiresAt: now + 60_000,
      });
      expect(await store.approveDeviceAuthRequest(request.id, "u-1", now)).toMatchObject({ status: "approved" });
      expect(await store.approveDeviceAuthRequest(request.id, "u-1", now + 1)).toBeNull();

      const expired = await store.createDeviceAuthRequest({
        deviceCodeHash: "device-hash-2",
        userCode: "IJKL-MNOP",
        deviceKind: "desktop",
        expiresAt: now - 1,
      });
      expect(await store.approveDeviceAuthRequest(expired.id, "u-1", now)).toBeNull();
    });

    it("denies pending device auth requests", async () => {
      const store = await makeStore();
      const now = Date.now();
      const request = await store.createDeviceAuthRequest({
        deviceCodeHash: "device-hash-1",
        userCode: "ABCD-EFGH",
        deviceKind: "desktop",
        expiresAt: now + 60_000,
      });
      expect(await store.denyDeviceAuthRequest(request.id, now)).toMatchObject({
        id: request.id,
        status: "denied",
      });
      expect(await store.denyDeviceAuthRequest(request.id, now + 1)).toBeNull();
      expect(await store.consumeDeviceAuthRequest(request.id, now + 1)).toBeNull();
    });
  });

  describe("archive control plane", () => {
    it("updates workspace archive settings (partial)", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "o@e.co", passwordHash: "h", displayName: "O" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const r1 = await store.updateWorkspaceArchiveSettings({ workspaceId: ws.id, archiveEnabled: true });
      expect(r1?.archiveEnabled).toBe(true);
      const r2 = await store.updateWorkspaceArchiveSettings({ workspaceId: ws.id, recoveryMode: "org-key", orgRecoveryPublicKey: "OPK" });
      expect(r2?.recoveryMode).toBe("org-key");
      expect(r2?.orgRecoveryPublicKey).toBe("OPK");
      const r3 = await store.updateWorkspaceArchiveSettings({ workspaceId: ws.id, orgRecoveryPublicKey: null });
      expect(r3?.orgRecoveryPublicKey).toBeUndefined();
      expect(await store.updateWorkspaceArchiveSettings({ workspaceId: "missing", archiveEnabled: true })).toBeNull();
    });

    it("creates, provisions, finds, lists, clears, and deletes org recovery shares", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "org@e.co", passwordHash: "h", displayName: "Org" });
      const ws = await store.createWorkspace({ name: "Org", ownerUserId: owner.id });
      const first = await store.createOrgRecoveryShare({
        workspaceId: ws.id,
        adminDeviceId: "admin-1",
        threshold: 3,
        totalShares: 5,
        sealedShare: "share-1",
        nonce: "nonce-1",
        senderPublicKey: "sender-1",
      });
      await store.createOrgRecoveryShare({
        workspaceId: ws.id,
        adminDeviceId: "admin-2",
        threshold: 3,
        totalShares: 5,
        sealedShare: "share-2",
        nonce: "nonce-2",
        senderPublicKey: "sender-2",
      });

      expect(first.createdAt).toEqual(expect.any(Number));
      expect(await store.listOrgRecoveryShares(ws.id)).toHaveLength(2);
      expect(await store.findOrgRecoveryShareForDevice(ws.id, "admin-1")).toMatchObject({ sealedShare: "share-1" });
      expect(await store.findOrgRecoveryShareForDevice(ws.id, "missing")).toBeNull();
      expect(await store.deleteOrgRecoveryShare(first.id)).toBe(true);
      expect(await store.deleteOrgRecoveryShare(first.id)).toBe(false);
      expect(await store.listOrgRecoveryShares(ws.id)).toHaveLength(1);

      const provisioned = await store.provisionOrgRecovery({
        workspaceId: ws.id,
        orgRecoveryPublicKey: "OPK",
        shares: [
          {
            adminDeviceId: "admin-3",
            threshold: 2,
            totalShares: 3,
            sealedShare: "share-3",
            nonce: "nonce-3",
            senderPublicKey: "sender-3",
          },
        ],
      });
      expect(provisioned?.workspace).toMatchObject({ id: ws.id, recoveryMode: "org-key", orgRecoveryPublicKey: "OPK" });
      expect(provisioned?.shares.map((share) => share.adminDeviceId)).toEqual(["admin-3"]);
      // The earlier generation's share (admin-2, under a different public key) survives:
      // archives written then are still wrapped to that key, so dropping its shares
      // would make them permanently unrecoverable.
      expect((await store.listOrgRecoveryShares(ws.id)).map((share) => share.adminDeviceId).sort())
        .toEqual(["admin-2", "admin-3"]);
      // Re-running the ceremony for the same generation replaces that generation only.
      await store.provisionOrgRecovery({
        workspaceId: ws.id,
        orgRecoveryPublicKey: "OPK",
        shares: [{ adminDeviceId: "admin-4", threshold: 2, totalShares: 3, sealedShare: "s4", nonce: "n4", senderPublicKey: "sp4" }],
      });
      expect((await store.listOrgRecoveryShares(ws.id)).map((share) => share.adminDeviceId).sort())
        .toEqual(["admin-2", "admin-4"]);
      expect(await store.provisionOrgRecovery({ workspaceId: "missing", orgRecoveryPublicKey: "OPK", shares: [] })).toBeNull();

      const cleared = await store.clearOrgRecovery(ws.id);
      expect(cleared).toMatchObject({ id: ws.id, recoveryMode: "none" });
      expect(cleared?.orgRecoveryPublicKey).toBeUndefined();
      expect(await store.listOrgRecoveryShares(ws.id)).toEqual([]);
      expect(await store.clearOrgRecovery("missing")).toBeNull();
    });

    it("creates a session archive idempotently and updates status", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "u@e.co", passwordHash: "h", displayName: "U" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const a = await store.createSessionArchive({ sessionId: "S1", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
      expect(a.status).toBe("active");
      expect(a.currentKeyId).toBe(0);
      const again = await store.createSessionArchive({ sessionId: "S1", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
      expect(again.id).toBe(a.id);
      expect(again.currentKeyId).toBe(0);
      expect(await store.findSessionArchive("S1")).toMatchObject({ id: a.id });
      expect(await store.updateSessionArchiveStatus(a.id, "complete")).toMatchObject({ status: "complete" });
      expect(await store.listSessionArchivesByWorkspace(ws.id)).toHaveLength(1);
    });

    it("increments the archive key epoch on the archive row", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "epoch@e.co", passwordHash: "h", displayName: "Epoch" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const archive = await store.createSessionArchive({ sessionId: "S-epoch", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });

      expect(await store.incrementArchiveKeyId(archive.id)).toBe(1);
      expect(await store.findSessionArchiveById(archive.id)).toMatchObject({ currentKeyId: 1 });
      expect(await store.incrementArchiveKeyId("missing")).toBeNull();
    });

    it("applies a rotation operation id at most once", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "epoch-idem@e.co", passwordHash: "h", displayName: "Idem" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const archive = await store.createSessionArchive({ sessionId: "S-epoch-idem", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });

      // First use of the id rotates even though lastRotationId starts null.
      expect(await store.incrementArchiveKeyId(archive.id, "op-1")).toBe(1);
      // A retry after a lost response must return the same epoch, not burn another.
      expect(await store.incrementArchiveKeyId(archive.id, "op-1")).toBe(1);
      expect(await store.findSessionArchiveById(archive.id)).toMatchObject({ currentKeyId: 1 });

      // A genuinely new operation still advances.
      expect(await store.incrementArchiveKeyId(archive.id, "op-2")).toBe(2);
      // Concurrent retries of one id collapse to a single increment.
      const [a, b] = await Promise.all([
        store.incrementArchiveKeyId(archive.id, "op-3"),
        store.incrementArchiveKeyId(archive.id, "op-3"),
      ]);
      expect([a, b]).toEqual([3, 3]);
      expect(await store.incrementArchiveKeyId("missing", "op-4")).toBeNull();
    });

    it("refuses to register a chunk when the archive has left the expected epoch", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "fence@e.co", passwordHash: "h", displayName: "Fence" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const a = await store.createSessionArchive({ sessionId: "S-fence", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });

      // Matching epoch registers as usual.
      expect(await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 0, objectKey: "k0", expectedKeyId: 0 }))
        .toMatchObject({ index: 0, keyId: 0 });

      await store.incrementArchiveKeyId(a.id);

      // Sealed under epoch 0, archive now at 1: must not be written at all.
      expect(await store.registerArchiveChunk({ archiveId: a.id, index: 1, keyId: 0, objectKey: "k1", expectedKeyId: 0 }))
        .toBeNull();
      expect(await store.listArchiveChunks(a.id)).toHaveLength(1);
      expect(await store.registerArchiveChunk({ archiveId: "missing", index: 0, keyId: 0, objectKey: "x", expectedKeyId: 0 }))
        .toBeNull();
    });

    it("persists machine id on a session archive when supplied", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "u-machine@e.co", passwordHash: "h", displayName: "U" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const archive = await store.createSessionArchive({
        sessionId: "S-machine",
        workspaceId: ws.id,
        ownerUserId: owner.id,
        vendor: "claude",
        machineId: "M1",
      });

      expect(archive.machineId).toBe("M1");
      expect(await store.findSessionArchive("S-machine")).toMatchObject({ machineId: "M1" });
    });

    it("leaves machine id undefined when a session archive is created without one", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "u-no-machine@e.co", passwordHash: "h", displayName: "U" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const archive = await store.createSessionArchive({
        sessionId: "S-no-machine",
        workspaceId: ws.id,
        ownerUserId: owner.id,
        vendor: "codex",
      });

      expect(archive.machineId).toBeUndefined();
      expect((await store.findSessionArchive("S-no-machine"))?.machineId).toBeUndefined();
    });

    it("registers + confirms chunks (re-stamps unconfirmed, freezes confirmed, accumulates counters)", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "x@e.co", passwordHash: "h", displayName: "X" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const a = await store.createSessionArchive({ sessionId: "S2", workspaceId: ws.id, ownerUserId: owner.id, vendor: "codex" });

      const c1 = await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 0, objectKey: "ws/W/sess/S2/0-0.bin" });
      expect(c1?.confirmed).toBe(false);
      // An unconfirmed slot belongs to a writer that abandoned it, so re-registering
      // re-stamps epoch and object key: the new writer seals under its own key, and
      // handing back the old stamp would pair its ciphertext with the wrong wrap.
      const c1b = await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 1, objectKey: "x" });
      expect(c1b).toMatchObject({ objectKey: "x", keyId: 1, confirmed: false });

      expect(await store.confirmArchiveChunk({ archiveId: a.id, index: 0, nonce: "n0", size: 100 })).toMatchObject({ confirmed: true, size: 100 });
      expect(await store.confirmArchiveChunk({ archiveId: a.id, index: 0, nonce: "n0", size: 100 })).toMatchObject({ confirmed: true });

      // Confirmed ciphertext is immutable - re-registering must not move it.
      expect(await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 7, objectKey: "moved" }))
        .toMatchObject({ objectKey: "x", keyId: 1, confirmed: true });

      const fresh = await store.findSessionArchiveById(a.id);
      expect(fresh?.chunkCount).toBe(1);
      expect(fresh?.totalBytes).toBe(100);

      expect(await store.confirmArchiveChunk({ archiveId: a.id, index: 99, nonce: "x", size: 1 })).toBeNull();
    });

    it("lists unconfirmed chunks older than a cutoff", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "g@e.co", passwordHash: "h", displayName: "G" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const a = await store.createSessionArchive({ sessionId: "S3", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
      await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 0, objectKey: "k0" });
      await store.registerArchiveChunk({ archiveId: a.id, index: 1, keyId: 0, objectKey: "k1" });
      await store.confirmArchiveChunk({ archiveId: a.id, index: 1, nonce: "n", size: 10 });
      const future = Date.now() + 60_000;
      const stale = await store.listUnconfirmedChunksOlderThan(future);
      expect(stale.map((c) => c.index)).toEqual([0]);
    });

    it("lists archive chunks ordered by key epoch then index", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "chunk-order@e.co", passwordHash: "h", displayName: "Chunk Order" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const archive = await store.createSessionArchive({ sessionId: "S-order", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
      await store.registerArchiveChunk({ archiveId: archive.id, index: 2, keyId: 1, objectKey: "k1-2" });
      await store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "k0-0" });
      await store.registerArchiveChunk({ archiveId: archive.id, index: 1, keyId: 1, objectKey: "k1-1" });

      expect((await store.listArchiveChunks(archive.id)).map((chunk) => [chunk.keyId, chunk.index])).toEqual([
        [0, 0],
        [1, 1],
        [1, 2],
      ]);
    });

    it("upserts and lists archive key wraps (owner + org)", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "k@e.co", passwordHash: "h", displayName: "K" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const a = await store.createSessionArchive({ sessionId: "S4", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
      await store.upsertArchiveKeyWrap({ archiveId: a.id, keyId: 0, recipient: "owner", boxed: "bO", nonce: "nO", senderPublicKey: "spk" });
      await store.upsertArchiveKeyWrap({ archiveId: a.id, keyId: 0, recipient: "org", boxed: "bX", nonce: "nX", senderPublicKey: "spk" });
      expect(await store.findArchiveKeyWrap(a.id, "owner", 0)).toMatchObject({ boxed: "bO" });
      expect((await store.listArchiveKeyWraps(a.id)).length).toBe(2);
      await store.upsertArchiveKeyWrap({ archiveId: a.id, keyId: 0, recipient: "owner", boxed: "bO2", nonce: "nO2", senderPublicKey: "spk2" });
      expect(await store.findArchiveKeyWrap(a.id, "owner", 0)).toMatchObject({ boxed: "bO2" });
    });

    it("delete cascades chunks + wraps", async () => {
      const store = await makeStore();
      const owner = await store.createUserWithPassword({ email: "d@e.co", passwordHash: "h", displayName: "D" });
      const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
      const a = await store.createSessionArchive({ sessionId: "S5", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
      await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 0, objectKey: "k" });
      await store.upsertArchiveKeyWrap({ archiveId: a.id, keyId: 0, recipient: "owner", boxed: "b", nonce: "n", senderPublicKey: "s" });
      expect(await store.deleteSessionArchive(a.id)).toBe(true);
      expect(await store.findSessionArchiveById(a.id)).toBeNull();
      expect(await store.listArchiveChunks(a.id)).toEqual([]);
      expect(await store.listArchiveKeyWraps(a.id)).toEqual([]);
    });
  });

  describe("machine writer lease (F1)", () => {
    const makeMachine = async (store: RelayStore, publicKey = "pk-fence") => {
      const owner = await store.createUserWithPassword({ email: `${publicKey}@e.co`, passwordHash: "h", displayName: "O" });
      return await store.createMachine(publicKey, "box", owner.id);
    };

    it("reports no lease for a machine no daemon has claimed", async () => {
      const store = await makeStore();
      const machine = await makeMachine(store);
      expect(await store.getMachineFence(machine.id)).toMatchObject({
        machineId: machine.id, fenceEpoch: 0, conflictCount: 0,
      });
      expect((await store.getMachineFence(machine.id))!.writerId).toBeUndefined();
      expect(await store.getMachineFence("missing")).toBeNull();
      expect(await store.claimMachineFence({ machineId: "missing", fenceEpoch: 1, writerId: "w", now: 1 })).toBeNull();
    });

    it("grants the lease to the first claim and re-admits the same writer on reconnect", async () => {
      const store = await makeStore();
      const machine = await makeMachine(store);
      const first = await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 1, writerId: "w-a", now: 100 });
      expect(first).toMatchObject({ outcome: "claimed", fence: { fenceEpoch: 1, writerId: "w-a", claimedAt: 100 } });
      expect(first!.supersededWriterId).toBeUndefined();

      // A dropped socket reconnects with the identical lease: it must not be locked out.
      const again = await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 1, writerId: "w-a", now: 200 });
      expect(again).toMatchObject({ outcome: "held", fence: { fenceEpoch: 1, writerId: "w-a" } });
      expect((await store.getMachineFence(machine.id))!.conflictCount).toBe(0);
    });

    it("hands the lease to a higher epoch and fences the previous holder", async () => {
      const store = await makeStore();
      const machine = await makeMachine(store);
      await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 4, writerId: "w-a", now: 100 });
      const taken = await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 5, writerId: "w-b", now: 200 });
      expect(taken).toMatchObject({ outcome: "claimed", fence: { fenceEpoch: 5, writerId: "w-b" }, supersededWriterId: "w-a" });

      const loser = await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 4, writerId: "w-a", now: 300 });
      expect(loser).toMatchObject({ outcome: "fenced", fence: { fenceEpoch: 5, writerId: "w-b" } });
      expect(loser!.fence.conflictCount).toBe(1);
      expect(loser!.fence.conflictAt).toBe(300);
    });

    it("fences a colliding epoch from a different writer", async () => {
      const store = await makeStore();
      const machine = await makeMachine(store);
      await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 2, writerId: "w-a", now: 100 });
      // Both hosts copied the same counter file, so their epochs collide; the holder id
      // is what tells them apart.
      const collision = await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 2, writerId: "w-b", now: 200 });
      expect(collision).toMatchObject({ outcome: "fenced", fence: { fenceEpoch: 2, writerId: "w-a", conflictCount: 1 } });
    });

    // F2 (go-services-migration architecture §10.1.2): the lease lives in its own row now,
    // and a machine acquires one lazily. Every path therefore has to treat "no fence row"
    // as the unclaimed fence the pre-split column defaults described.
    it("treats a machine with no fence row as one holding the default fence", async () => {
      const store = await makeStore();
      const machine = await makeMachine(store);
      // Nothing has claimed or refused anything for this machine, so no fence row exists.
      expect(await store.getMachineFence(machine.id)).toEqual({
        machineId: machine.id, fenceEpoch: 0, conflictCount: 0,
      });
      // A conflict recorded before any claim still lands, and starts the count at 1.
      expect(await store.recordMachineFenceConflict(machine.id, 700)).toEqual({
        machineId: machine.id, fenceEpoch: 0, conflictCount: 1, conflictAt: 700,
      });

      // ...and a first claim on a fence-row-less machine takes the lease outright, rather
      // than being fenced by a phantom holder.
      const other = await makeMachine(store, "pk-fence-lazy");
      const claim = await store.claimMachineFence({ machineId: other.id, fenceEpoch: 1, writerId: "w-first", now: 800 });
      expect(claim).toMatchObject({ outcome: "claimed", fence: { fenceEpoch: 1, writerId: "w-first", claimedAt: 800 } });
      expect(claim!.supersededWriterId).toBeUndefined();
    });

    // Epoch 0 is the sentinel `decideFenceClaim` reads as "nobody holds this", so a daemon
    // whose counter file is still at 0 must be admitted, not fenced by its own absence.
    it("admits an epoch-0 first claim on a machine with no fence row", async () => {
      const store = await makeStore();
      const machine = await makeMachine(store);
      const claim = await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 0, writerId: "w-zero", now: 900 });
      expect(claim).toMatchObject({ outcome: "claimed", fence: { fenceEpoch: 0, writerId: "w-zero", claimedAt: 900 } });
      // The row now names a holder, so a second process at the same epoch is fenced.
      const rival = await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 0, writerId: "w-other", now: 950 });
      expect(rival).toMatchObject({ outcome: "fenced", fence: { fenceEpoch: 0, writerId: "w-zero", conflictCount: 1 } });
    });

    it("records a conflict raised by a rejected HTTP write", async () => {
      const store = await makeStore();
      const machine = await makeMachine(store);
      await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 3, writerId: "w-a", now: 100 });
      expect(await store.recordMachineFenceConflict(machine.id, 400)).toMatchObject({
        fenceEpoch: 3, writerId: "w-a", conflictCount: 1, conflictAt: 400,
      });
      expect(await store.recordMachineFenceConflict(machine.id, 500)).toMatchObject({ conflictCount: 2, conflictAt: 500 });
      expect(await store.recordMachineFenceConflict("missing", 500)).toBeNull();
    });
  });

  // Deliberately last in the suite. These cases leave the Prisma connection pool
  // warm, and a warm pool is what lets *any* later concurrent case actually run
  // in parallel — which surfaces an unrelated, pre-existing serialization
  // failure in incrementArchiveKeyId (a SERIALIZABLE transaction with no 40001
  // retry, issue #98). Running last keeps that latent defect exactly as latent
  // as it was, rather than smuggling an unrelated fix into a security change.
  // Once #98 is fixed this ordering constraint can be dropped.
  describe("RelayStore concurrency", () => {
    it("lets exactly one of many concurrent revokes claim a refresh token", async () => {
      const store = await makeStore();
      const user = await store.createUserWithPassword({
        email: "a@b.co",
        passwordHash: "hash",
        displayName: "A",
      });
      // Fired together so a read-then-write cannot be masked by sequencing: on
      // Postgres under READ COMMITTED every transaction's SELECT can still see
      // the pre-update snapshot, so all of them observe revokedAt = null and all
      // of their UPDATEs then match on tokenHash alone.
      //
      // Repeated because the *first* round does not race — a cold pool
      // serialises it, and a single round therefore passed against the unfixed
      // store. Rounds 2+ measured 8/8 winners every time before the guard moved
      // into the UPDATE's WHERE.
      const winners: number[] = [];
      for (let round = 0; round < 4; round++) {
        const tokenHash = `refresh-${round}`;
        await store.createRefreshToken({ tokenHash, userId: user.id, expiresAt: Date.now() + 60_000 });
        const now = Date.now();
        const results = await Promise.all(Array.from({ length: 8 }, () => store.revokeRefreshToken(tokenHash, now)));
        winners.push(results.filter((row) => row !== null).length);
      }
      expect(winners).toEqual([1, 1, 1, 1]);
    });
  });
}

runStoreSuite(async () => new InMemoryRelayStore());

const TEST_DB = resolveTestDatabase();
if (TEST_DB.skipReason !== undefined) console.warn(`[relay tests] DB-live suites skipped: ${TEST_DB.skipReason}`);
const DB_URL = TEST_DB.url;
(DB_URL ? describe : describe.skip)("PrismaRelayStore (DB live)", () => {
  let prisma: PrismaClient;
  beforeAll(async () => { prisma = new PrismaClient({ datasources: { db: { url: DB_URL! } } }); });
  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    // Truncate the U1/U2 tables to keep cases independent; reuse RESTART IDENTITY for cleanliness.
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE "OrgRecoveryShare", "RecoveryShare", "ArchiveKeyWrap", "ArchiveChunk", "SessionArchive", "DeviceAuthRequest", "AuthKey", "WorkspaceInvite", "WorkspaceProjectMember", "WorkspaceProject", "WorkspaceMember", "Workspace", "RefreshToken", "EmailVerification", "UserRecoveryWrap", "Device", "User" RESTART IDENTITY CASCADE;`);
  });
  runStoreSuite(async () => new PrismaRelayStore(prisma));

  /**
   * F2 (go-services-migration architecture §5, §10.1.2): `Machine` was split into identity
   * and `MachineFence`. These cases need a real database — the first replays the migration's
   * own backfill statement, and the second needs genuine concurrent transactions, which the
   * in-memory store cannot have.
   */
  describe("machine writer lease split (F2)", () => {
    const machineFor = async (store: PrismaRelayStore, key: string) => {
      const owner = await store.createUserWithPassword({ email: `${key}@e.co`, passwordHash: "h", displayName: "O" });
      return await store.createMachine(key, "box", owner.id);
    };

    /** The migration's backfill, read from the migration itself rather than restated here. */
    const backfillStatement = (): string => {
      const sql = readFileSync(
        new URL("../prisma/migrations/20260815090000_f2_machine_fence_split/migration.sql", import.meta.url),
        "utf8",
      );
      const start = sql.indexOf("INSERT INTO \"MachineFence\"");
      const end = sql.indexOf(";", start);
      if (start === -1 || end === -1) throw new Error("backfill statement not found in the F2 migration");
      return sql.slice(start, end);
    };

    it("backfills a pre-split lease so no machine loses the one it holds", async () => {
      const store = new PrismaRelayStore(prisma);
      const held = await machineFor(store, "pk-backfill-held");
      const never = await machineFor(store, "pk-backfill-never");
      // Reproduce the pre-split state: the lease lives only in Machine's columns, and the
      // new table has no row for either machine.
      await prisma.$executeRawUnsafe(`DELETE FROM "MachineFence" WHERE "machineId" IN ($1, $2)`, held.id, never.id);
      await prisma.$executeRawUnsafe(
        `UPDATE "Machine" SET "fenceEpoch" = 9, "fenceWriterId" = 'w-legacy', "fenceClaimedAt" = to_timestamp(1500) AT TIME ZONE 'UTC', "fenceConflictCount" = 4, "fenceConflictAt" = to_timestamp(1600) AT TIME ZONE 'UTC' WHERE "id" = $1`,
        held.id,
      );

      await prisma.$executeRawUnsafe(backfillStatement());

      // The holder keeps every field of its lease, so the writer that held it before the
      // deploy still holds it after.
      expect(await store.getMachineFence(held.id)).toEqual({
        machineId: held.id, fenceEpoch: 9, writerId: "w-legacy", claimedAt: 1500_000, conflictCount: 4, conflictAt: 1600_000,
      });
      // A machine that never claimed lands on the unclaimed fence — the same answer it gave
      // before the split, and the same one a missing row gives.
      expect(await store.getMachineFence(never.id)).toEqual({
        machineId: never.id, fenceEpoch: 0, conflictCount: 0,
      });
      // The superseded writer stays superseded: its old epoch is still fenced afterwards.
      expect(await store.claimMachineFence({ machineId: held.id, fenceEpoch: 8, writerId: "w-stale", now: 1700 }))
        .toMatchObject({ outcome: "fenced", fence: { fenceEpoch: 9, writerId: "w-legacy", conflictCount: 5 } });
    });

    it("is idempotent and never overwrites a lease claimed after the backfill", async () => {
      const store = new PrismaRelayStore(prisma);
      const machine = await machineFor(store, "pk-backfill-twice");
      await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 3, writerId: "w-new", now: 100 });
      // Machine's columns still hold the pre-split defaults (nothing writes them any more),
      // so a re-run of the backfill must not drag the lease back to epoch 0.
      await prisma.$executeRawUnsafe(backfillStatement());
      expect(await store.getMachineFence(machine.id)).toMatchObject({ fenceEpoch: 3, writerId: "w-new" });
    });

    /**
     * The claim is a compare-and-set across two tables now, and Serializable is what makes
     * it one. Racing writers must not both read the old mark and both conclude they took
     * the lease. Weakening the transaction (dropping the isolation level, or splitting the
     * read from the write) makes this case report two winners.
     */
    const raceClaims = async (
      store: PrismaRelayStore,
      machineId: string,
      epoch: number,
      writers: string[],
    ) => {
      const results = await Promise.allSettled(
        writers.map((writerId) => store.claimMachineFence({ machineId, fenceEpoch: epoch, writerId, now: 1000 })),
      );
      const winners = results.flatMap((r, i) =>
        r.status === "fulfilled" && r.value?.outcome === "claimed" ? [writers[i]!] : []);
      return { winners, results };
    };

    it("admits exactly one of several writers racing a first claim", async () => {
      const store = new PrismaRelayStore(prisma);
      // Repeated: a race that happens to serialize cleanly proves nothing, so several
      // machines are raced and every one of them must have a single winner.
      for (let round = 0; round < 4; round += 1) {
        const machine = await machineFor(store, `pk-race-first-${round}`);
        const { winners } = await raceClaims(store, machine.id, 1, ["w-1", "w-2", "w-3", "w-4"]);
        expect(winners).toHaveLength(1);
        // Whoever won is the writer on record; nobody overwrote them on the way out.
        expect((await store.getMachineFence(machine.id))!.writerId).toBe(winners[0]);
      }
    });

    it("admits exactly one of several writers racing an existing lease", async () => {
      const store = new PrismaRelayStore(prisma);
      for (let round = 0; round < 4; round += 1) {
        const machine = await machineFor(store, `pk-race-held-${round}`);
        // The post-backfill shape: a fence row already exists, held by an older epoch.
        await store.claimMachineFence({ machineId: machine.id, fenceEpoch: 1, writerId: "w-old", now: 100 });
        const { winners } = await raceClaims(store, machine.id, 2, ["w-a", "w-b", "w-c", "w-d"]);
        expect(winners).toHaveLength(1);
        const fence = (await store.getMachineFence(machine.id))!;
        expect(fence.writerId).toBe(winners[0]);
        expect(fence.fenceEpoch).toBe(2);
      }
    });
  });
});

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
      sessionId: "s-1", machineId: machine.id, state: "alive" as const,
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

  it("keeps one grant per key epoch rather than replacing the previous one", async () => {
    const store = new InMemoryRelayStore();
    await store.upsertKeyGrant(grant({ keyId: 0, boxedKey: "bk-e0" }));
    await store.upsertKeyGrant(grant({ keyId: 1, boxedKey: "bk-e1" }));
    // Same epoch replaces, as before.
    await store.upsertKeyGrant(grant({ keyId: 1, boxedKey: "bk-e1b" }));

    const grants = await store.listKeyGrants("m-1", "u-1");
    // The epoch-0 grant survives, so the grantee can still open the older chunks.
    expect(grants.map((g) => [g.keyId, g.boxedKey])).toEqual([[0, "bk-e0"], [1, "bk-e1b"]]);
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
      sessionId: "s-1", machineId: machine.id, state: "alive" as const,
      status: "running" as const, encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    };
    await store.upsertSession(session);
    expect(await store.findSession("s-1")).toEqual(session);
    expect(await store.findSession("nope")).toBeNull();
  });
});
