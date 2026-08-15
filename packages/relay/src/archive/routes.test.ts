import { afterEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { RelayAuth } from "../auth.js";
import { InMemoryPresenceTracker } from "../presence.js";
import { InMemoryRelayStore } from "../store.js";
import { NullArchiveStorage } from "./s3.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");
type TestContext = Awaited<ReturnType<typeof buildTestApp>>;

class FakeArchiveStorage extends NullArchiveStorage {
  override readonly bucket = "test-bucket";
  override readonly urlTtlSeconds = 123;

  override async presignPut(objectKey: string): Promise<string> {
    return `https://archive.test/${objectKey}?put=1`;
  }

  override async presignGet(objectKey: string): Promise<string> {
    return `https://archive.test/${objectKey}?get=1`;
  }
}

async function buildTestApp(archive: FakeArchiveStorage | null = new FakeArchiveStorage()): Promise<{
  app: FastifyInstance;
  store: InMemoryRelayStore;
  auth: RelayAuth;
  shareEvents: EventEmitter;
}> {
  const store = new InMemoryRelayStore();
  const auth = new RelayAuth(SECRET);
  const shareEvents = new EventEmitter();
  const app = await buildApp({
    store,
    auth,
    archive: archive ?? undefined,
    shareEvents,
    presence: new InMemoryPresenceTracker(),
    online: new Set(),
    advertisements: new Map(),
    inviteTtlMs: 900_000,
  });
  return { app, store, auth, shareEvents };
}

async function tokenFor(auth: RelayAuth, userId: string): Promise<string> {
  return auth.issueToken({ kind: "user", id: userId });
}

async function createUser(store: InMemoryRelayStore, email: string, displayName = email) {
  return store.createUserWithPassword({ email, passwordHash: "h", displayName });
}

async function createEnabledArchive(ctx: TestContext, sessionId: string) {
  const owner = await createUser(ctx.store, `${sessionId}@example.com`, "Owner");
  const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
  await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
  await ctx.store.setUserRecoveryKey({ userId: owner.id, recoveryPublicKey: "UPK", recoveryCodeWrap: "{}" });
  const archive = await ctx.store.createSessionArchive({ sessionId, workspaceId: workspace.id, ownerUserId: owner.id, vendor: "claude" });
  return { owner, workspace, archive };
}

function keyWrapPayload(recipient: "owner" | "org") {
  return { keyId: 0, recipient, boxed: "boxed", nonce: "nonce", senderPublicKey: "SPK" };
}

async function createForkFixture(ctx: TestContext) {
  const owner = await createUser(ctx.store, "fork-owner@example.com", "Owner");
  const member = await createUser(ctx.store, "fork-member@example.com", "Member");
  const outsider = await createUser(ctx.store, "fork-outsider@example.com", "Outsider");
  const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
  await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });
  const machine = await ctx.store.createMachine("pk-target", "target", owner.id, workspace.id);
  const archive = await ctx.store.createSessionArchive({
    sessionId: "S-fork-source",
    workspaceId: workspace.id,
    ownerUserId: owner.id,
    vendor: "claude",
  });
  return { owner, member, outsider, workspace, machine, archive };
}

async function createRotateFixture(ctx: TestContext) {
  const owner = await createUser(ctx.store, "rotate-owner@example.com", "Owner");
  const admin = await createUser(ctx.store, "rotate-admin@example.com", "Admin");
  const member = await createUser(ctx.store, "rotate-member@example.com", "Member");
  const outsider = await createUser(ctx.store, "rotate-outsider@example.com", "Outsider");
  const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
  await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: admin.id, role: "admin" });
  await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });
  const machine = await ctx.store.createMachine("pk-rotate-target", "rotate-target", owner.id, workspace.id);
  const archive = await ctx.store.createSessionArchive({
    sessionId: "S-rotate-source",
    workspaceId: workspace.id,
    ownerUserId: owner.id,
    machineId: machine.id,
    vendor: "claude",
  });
  return { owner, admin, member, outsider, workspace, machine, archive };
}

/** An archive owned by a machine, so the F1 writer lease applies to it. */
async function createFencedFixture(ctx: TestContext, sessionId = "S-fence") {
  const owner = await createUser(ctx.store, `${sessionId}@example.com`, "Owner");
  const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
  await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
  await ctx.store.setUserRecoveryKey({ userId: owner.id, recoveryPublicKey: "UPK", recoveryCodeWrap: "{}" });
  const machine = await ctx.store.createMachine(`pk-${sessionId}`, "box", owner.id, workspace.id);
  const archive = await ctx.store.createSessionArchive({
    sessionId, workspaceId: workspace.id, ownerUserId: owner.id, machineId: machine.id, vendor: "claude",
  });
  const headers = { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` };
  return { owner, workspace, machine, archive, headers };
}

describe("archive routes", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("returns 403 when archive is disabled for the workspace", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "owner@example.com", passwordHash: "h", displayName: "Owner" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const token = await tokenFor(ctx.auth, owner.id);

    const res = await app.inject({
      method: "POST",
      url: "/archives",
      headers: { authorization: `Bearer ${token}` },
      payload: { sessionId: "S-disabled", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "claude" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "archive disabled for workspace" });
  });

  it("returns 412 when the session owner has no recovery key", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "norec@example.com", passwordHash: "h", displayName: "No Recovery" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    const token = await tokenFor(ctx.auth, owner.id);

    const res = await app.inject({
      method: "POST",
      url: "/archives",
      headers: { authorization: `Bearer ${token}` },
      payload: { sessionId: "S-norec", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "codex" },
    });
    expect(res.statusCode).toBe(412);
    expect(res.json()).toEqual({ error: "session owner has no recovery key" });
  });

  it("enables archive, provisions owner recovery, and creates an archive", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "happy@example.com", passwordHash: "h", displayName: "Happy" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const token = await tokenFor(ctx.auth, owner.id);

    const settings = await app.inject({
      method: "PUT",
      url: `/workspaces/${workspace.id}/archive-settings`,
      headers: { authorization: `Bearer ${token}` },
      payload: { archiveEnabled: true, archiveRetentionDays: 30, recoveryMode: "org-key", orgRecoveryPublicKey: "OPK" },
    });
    expect(settings.statusCode).toBe(200);
    expect(settings.json()).toMatchObject({ archiveEnabled: true, archiveRetentionDays: 30, recoveryMode: "org-key", orgRecoveryPublicKey: "OPK" });

    await ctx.store.setUserRecoveryKey({ userId: owner.id, recoveryPublicKey: "UPK", recoveryCodeWrap: "{}" });
    const created = await app.inject({
      method: "POST",
      url: "/archives",
      headers: { authorization: `Bearer ${token}` },
      payload: { sessionId: "S-happy", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "claude" },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      sessionId: "S-happy",
      workspaceId: workspace.id,
      ownerUserId: owner.id,
      ownerRecoveryPublicKey: "UPK",
      orgRecoveryPublicKey: "OPK",
      status: "active",
    });
  });

  it("registers a chunk and returns a pre-signed PUT URL containing the object key", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "chunk@example.com", passwordHash: "h", displayName: "Chunk" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    await ctx.store.setUserRecoveryKey({ userId: owner.id, recoveryPublicKey: "UPK", recoveryCodeWrap: "{}" });
    const token = await tokenFor(ctx.auth, owner.id);
    await ctx.store.createSessionArchive({ sessionId: "S-chunk", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "claude" });

    const res = await app.inject({
      method: "POST",
      url: "/archives/S-chunk/chunks",
      headers: { authorization: `Bearer ${token}` },
      payload: { index: 7 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      index: 7,
      objectKey: `ws/${workspace.id}/sess/S-chunk/0-7.bin`,
      ttlSeconds: 123,
    });
    expect(res.json().putUrl).toContain(`ws/${workspace.id}/sess/S-chunk/0-7.bin`);
  });

  it("registers chunks using the archive's current key id instead of client input", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "chunk-epoch@example.com", passwordHash: "h", displayName: "Chunk Epoch" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    const archive = await ctx.store.createSessionArchive({ sessionId: "S-chunk-epoch", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "claude" });
    await ctx.store.incrementArchiveKeyId(archive.id);

    const res = await app.inject({
      method: "POST",
      url: "/archives/S-chunk-epoch/chunks",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      payload: { index: 3, keyId: 0 },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      index: 3,
      objectKey: `ws/${workspace.id}/sess/S-chunk-epoch/1-3.bin`,
    });
    expect(await ctx.store.listArchiveChunks(archive.id)).toMatchObject([{
      index: 3,
      keyId: 1,
      objectKey: `ws/${workspace.id}/sess/S-chunk-epoch/1-3.bin`,
    }]);
  });

  it("keeps a plain workspace member out of another user's archive control plane", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const { owner, workspace, archive } = await createEnabledArchive(ctx, "S-acl");
    const member = await createUser(ctx.store, "acl-member@example.com", "Member");
    await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });
    const asMember = { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` };

    // A member could otherwise pre-confirm the owner's next index or end the archive.
    for (const call of [
      { method: "POST" as const, url: "/archives/S-acl/chunks", payload: { index: 0 } },
      { method: "PUT" as const, url: "/archives/S-acl/chunks/0", payload: { nonce: "n", size: 1 } },
      { method: "PATCH" as const, url: "/archives/S-acl", payload: { status: "complete" } },
    ]) {
      const res = await app.inject({ ...call, headers: asMember });
      expect(res.statusCode).toBe(403);
    }
    expect(await ctx.store.listArchiveChunks(archive.id)).toEqual([]);
    expect(await ctx.store.findSessionArchiveById(archive.id)).toMatchObject({ status: "active" });

    // The owner - which is how the daemon authenticates - still can.
    const asOwner = { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` };
    expect((await app.inject({ method: "POST", url: "/archives/S-acl/chunks", headers: asOwner, payload: { index: 0 } })).statusCode).toBe(200);
  });

  it("lets a machine-shared non-member read an archive from that machine", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await createUser(ctx.store, "share-owner@example.com", "Owner");
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    await ctx.store.setUserRecoveryKey({ userId: owner.id, recoveryPublicKey: "UPK", recoveryCodeWrap: "{}" });
    const machine = await ctx.store.createMachine("pk-shared", "shared-box", owner.id, workspace.id);
    const archive = await ctx.store.createSessionArchive({
      sessionId: "S-shared", workspaceId: workspace.id, ownerUserId: owner.id,
      vendor: "claude", machineId: machine.id,
    });
    await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "cs" });
    await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 0, nonce: "ns", size: 5 });

    // Shared onto the machine only - deliberately not a workspace member.
    const sharee = await createUser(ctx.store, "sharee@example.com", "Sharee");
    await ctx.store.upsertShare(machine.id, sharee.id, "collaborator");
    await ctx.store.upsertKeyGrant({
      scope: "session", machineId: machine.id, sessionId: "S-shared",
      granteeUserId: sharee.id, keyId: 0,
      boxedKey: "boxed-sharee", nonce: "n-sharee", senderPublicKey: "sender",
    });

    const res = await app.inject({
      method: "GET",
      url: "/archives/S-shared/contents",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, sharee.id)}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().unwraps).toMatchObject([{ kind: "grant", keyId: 0, boxed: "boxed-sharee" }]);
  });

  it("rejects a chunk registration whose expectedKeyId is no longer current", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "cas@example.com", passwordHash: "h", displayName: "Cas" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    const archive = await ctx.store.createSessionArchive({ sessionId: "S-cas", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "claude" });
    await ctx.store.incrementArchiveKeyId(archive.id); // now at epoch 1

    const stale = await app.inject({
      method: "POST",
      url: "/archives/S-cas/chunks",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      payload: { index: 0, expectedKeyId: 0 },
    });

    // Sealed under epoch 0, so it must not be stamped with epoch 1's wraps.
    expect(stale.statusCode).toBe(409);
    expect(await ctx.store.listArchiveChunks(archive.id)).toEqual([]);

    const current = await app.inject({
      method: "POST",
      url: "/archives/S-cas/chunks",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      payload: { index: 0, expectedKeyId: 1 },
    });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({ index: 0, keyId: 1 });
  });

  it("re-stamps an unconfirmed chunk but refuses to re-register a confirmed one", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "restamp@example.com", passwordHash: "h", displayName: "Restamp" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    const archive = await ctx.store.createSessionArchive({ sessionId: "S-restamp", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "claude" });
    const auth = { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` };

    // A predecessor registers index 0 at epoch 0 and dies before confirming.
    await app.inject({ method: "POST", url: "/archives/S-restamp/chunks", headers: auth, payload: { index: 0 } });
    await ctx.store.incrementArchiveKeyId(archive.id);

    const restamped = await app.inject({
      method: "POST", url: "/archives/S-restamp/chunks", headers: auth, payload: { index: 0, expectedKeyId: 1 },
    });
    expect(restamped.statusCode).toBe(200);
    expect(restamped.json()).toMatchObject({
      keyId: 1,
      objectKey: `ws/${workspace.id}/sess/S-restamp/1-0.bin`,
    });

    await app.inject({
      method: "PUT", url: "/archives/S-restamp/chunks/0", headers: auth, payload: { nonce: "n", size: 4 },
    });
    const afterConfirm = await app.inject({
      method: "POST", url: "/archives/S-restamp/chunks", headers: auth, payload: { index: 0, expectedKeyId: 1 },
    });
    expect(afterConfirm.statusCode).toBe(409);
  });

  it("refuses a confirmation whose registration was superseded by a re-stamp", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "late@example.com", passwordHash: "h", displayName: "Late" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    const archive = await ctx.store.createSessionArchive({ sessionId: "S-late", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "claude" });
    const auth = { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` };

    // Writer A registers index 0 at epoch 0, then dies before confirming.
    await app.inject({ method: "POST", url: "/archives/S-late/chunks", headers: auth, payload: { index: 0 } });
    // Writer B resumes, claims epoch 1, and re-stamps the same slot.
    await ctx.store.incrementArchiveKeyId(archive.id);
    await app.inject({ method: "POST", url: "/archives/S-late/chunks", headers: auth, payload: { index: 0, expectedKeyId: 1 } });

    // A's confirmation arrives late; it must not attach its nonce to B's ciphertext.
    const late = await app.inject({
      method: "PUT", url: "/archives/S-late/chunks/0", headers: auth,
      payload: { nonce: "nonce-A", size: 10, expectedKeyId: 0 },
    });
    expect(late.statusCode).toBe(409);
    expect(await ctx.store.listArchiveChunks(archive.id)).toMatchObject([{ confirmed: false, keyId: 1 }]);
    expect(await ctx.store.findSessionArchiveById(archive.id)).toMatchObject({ chunkCount: 0 });

    // B's own confirmation still succeeds.
    const good = await app.inject({
      method: "PUT", url: "/archives/S-late/chunks/0", headers: auth,
      payload: { nonce: "nonce-B", size: 20, expectedKeyId: 1 },
    });
    expect(good.statusCode).toBe(200);
    expect(good.json()).toMatchObject({ nonce: "nonce-B", keyId: 1, confirmed: true });
  });

  it("confirms a chunk and increments archive counters", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "confirm@example.com", passwordHash: "h", displayName: "Confirm" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    const archive = await ctx.store.createSessionArchive({ sessionId: "S-confirm", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "codex" });
    await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "k0" });
    const token = await tokenFor(ctx.auth, owner.id);

    const res = await app.inject({
      method: "PUT",
      url: "/archives/S-confirm/chunks/0",
      headers: { authorization: `Bearer ${token}` },
      payload: { nonce: "n0", size: 100 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ index: 0, keyId: 0, nonce: "n0", size: 100, confirmed: true });
    expect(await ctx.store.findSessionArchiveById(archive.id)).toMatchObject({ chunkCount: 1, totalBytes: 100 });
  });

  it("requires an admin role for workspace archive settings", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "owner2@example.com", passwordHash: "h", displayName: "Owner" });
    const admin = await ctx.store.createUserWithPassword({ email: "admin@example.com", passwordHash: "h", displayName: "Admin" });
    const member = await ctx.store.createUserWithPassword({ email: "member@example.com", passwordHash: "h", displayName: "Member" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: admin.id, role: "admin" });
    await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });

    const denied = await app.inject({
      method: "PUT",
      url: `/workspaces/${workspace.id}/archive-settings`,
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
      payload: { archiveEnabled: true },
    });
    // 401, not the 403 its file-mates answer: this is a `/workspaces/:id*` route, and all ten of
    // the others answer 401 (issue #104 item 3). See the comment on the handler.
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toEqual({ error: "unauthorized" });

    // ...and the same answer for a workspace that does not exist, which is the property rather
    // than the number: a caller with a valid token must not learn which workspace ids are real.
    const unknown = await app.inject({
      method: "PUT",
      url: `/workspaces/${randomUUID()}/archive-settings`,
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
      payload: { archiveEnabled: true },
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toEqual(denied.json());

    const allowed = await app.inject({
      method: "PUT",
      url: `/workspaces/${workspace.id}/archive-settings`,
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, admin.id)}` },
      payload: { archiveEnabled: true },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ archiveEnabled: true });
  });

  it("returns 409 when enabling archive without configured storage", async () => {
    const ctx = await buildTestApp(null);
    app = ctx.app;
    const owner = await ctx.store.createUserWithPassword({ email: "nostore@example.com", passwordHash: "h", displayName: "No Store" });
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const token = await tokenFor(ctx.auth, owner.id);

    const res = await app.inject({
      method: "PUT",
      url: `/workspaces/${workspace.id}/archive-settings`,
      headers: { authorization: `Bearer ${token}` },
      payload: { archiveEnabled: true },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "archive storage not configured" });
  });

  it("returns 409 when registering a chunk without configured archive storage", async () => {
    const ctx = await buildTestApp(null);
    app = ctx.app;
    const { owner } = await createEnabledArchive(ctx, "S-no-storage-chunk");

    const res = await app.inject({
      method: "POST",
      url: "/archives/S-no-storage-chunk/chunks",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      payload: { index: 0 },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "archive storage not configured" });
  });

  it("reads archives using the workspace from the archive row for access checks", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const { owner, workspace } = await createEnabledArchive(ctx, "S-read-acl");
    const member = await createUser(ctx.store, "read-member@example.com", "Member");
    const outsider = await createUser(ctx.store, "read-outsider@example.com", "Outsider");
    const otherWorkspace = await ctx.store.createWorkspace({ name: "Other", ownerUserId: outsider.id });
    await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: otherWorkspace.id, archiveEnabled: true });

    const denied = await app.inject({
      method: "GET",
      url: "/archives/S-read-acl",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, outsider.id)}` },
    });
    expect(denied.statusCode).toBe(403);

    const allowed = await app.inject({
      method: "GET",
      url: "/archives/S-read-acl",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ sessionId: "S-read-acl", workspaceId: workspace.id, ownerUserId: owner.id });
  });

  it("patches archive status for members and rejects non-members", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const { owner } = await createEnabledArchive(ctx, "S-patch-acl");
    const outsider = await createUser(ctx.store, "patch-outsider@example.com", "Outsider");

    const denied = await app.inject({
      method: "PATCH",
      url: "/archives/S-patch-acl",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, outsider.id)}` },
      payload: { status: "complete" },
    });
    expect(denied.statusCode).toBe(403);

    const allowed = await app.inject({
      method: "PATCH",
      url: "/archives/S-patch-acl",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      payload: { status: "complete" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ sessionId: "S-patch-acl", status: "complete" });
  });

  it("enforces recipient-specific ACLs for archive key wraps", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const workspaceOwner = await createUser(ctx.store, "kw-workspace-owner@example.com", "Workspace Owner");
    const archiveOwner = await createUser(ctx.store, "kw-archive-owner@example.com", "Archive Owner");
    const member = await createUser(ctx.store, "kw-member@example.com", "Member");
    const admin = await createUser(ctx.store, "kw-admin@example.com", "Admin");
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: workspaceOwner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: archiveOwner.id, role: "member" });
    await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });
    await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: admin.id, role: "admin" });
    await ctx.store.createSessionArchive({ sessionId: "S-keywrap-acl", workspaceId: workspace.id, ownerUserId: archiveOwner.id, vendor: "codex" });

    const memberOwnerWrap = await app.inject({
      method: "POST",
      url: "/archives/S-keywrap-acl/keywraps",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
      payload: keyWrapPayload("owner"),
    });
    expect(memberOwnerWrap.statusCode).toBe(403);

    const memberOrgWrap = await app.inject({
      method: "POST",
      url: "/archives/S-keywrap-acl/keywraps",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
      payload: keyWrapPayload("org"),
    });
    expect(memberOrgWrap.statusCode).toBe(403);

    const ownerWrap = await app.inject({
      method: "POST",
      url: "/archives/S-keywrap-acl/keywraps",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, archiveOwner.id)}` },
      payload: keyWrapPayload("owner"),
    });
    expect(ownerWrap.statusCode).toBe(200);

    const adminWrap = await app.inject({
      method: "POST",
      url: "/archives/S-keywrap-acl/keywraps",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, admin.id)}` },
      payload: keyWrapPayload("org"),
    });
    expect(adminWrap.statusCode).toBe(200);
  });

  it("binds archive creation to the caller unless the caller can manage the workspace", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const workspaceOwner = await createUser(ctx.store, "create-workspace-owner@example.com", "Workspace Owner");
    const targetOwner = await createUser(ctx.store, "create-target-owner@example.com", "Target Owner");
    const member = await createUser(ctx.store, "create-member@example.com", "Member");
    const admin = await createUser(ctx.store, "create-admin@example.com", "Admin");
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: workspaceOwner.id });
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
    await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });
    await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: admin.id, role: "admin" });
    await ctx.store.setUserRecoveryKey({ userId: targetOwner.id, recoveryPublicKey: "UPK-target", recoveryCodeWrap: "{}" });

    const denied = await app.inject({
      method: "POST",
      url: "/archives",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
      payload: { sessionId: "S-spoof-member", workspaceId: workspace.id, ownerUserId: targetOwner.id, vendor: "claude" },
    });
    expect(denied.statusCode).toBe(403);

    const allowed = await app.inject({
      method: "POST",
      url: "/archives",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, admin.id)}` },
      payload: { sessionId: "S-spoof-admin", workspaceId: workspace.id, ownerUserId: targetOwner.id, vendor: "claude" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ sessionId: "S-spoof-admin", ownerUserId: targetOwner.id });
  });

  it("rejects chunk registration after archival is disabled for the workspace", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const { owner, workspace } = await createEnabledArchive(ctx, "S-disabled-after-create");
    await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: false });

    const res = await app.inject({
      method: "POST",
      url: "/archives/S-disabled-after-create/chunks",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      payload: { index: 0 },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "archive disabled for workspace" });
  });

  it("requires orgRecoveryPublicKey when setting org-key recovery mode", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const owner = await createUser(ctx.store, "settings-owner@example.com", "Owner");
    const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const token = await tokenFor(ctx.auth, owner.id);

    const denied = await app.inject({
      method: "PUT",
      url: `/workspaces/${workspace.id}/archive-settings`,
      headers: { authorization: `Bearer ${token}` },
      payload: { recoveryMode: "org-key" },
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.json()).toEqual({ error: "org-key mode requires orgRecoveryPublicKey" });

    const allowed = await app.inject({
      method: "PUT",
      url: `/workspaces/${workspace.id}/archive-settings`,
      headers: { authorization: `Bearer ${token}` },
      payload: { recoveryMode: "org-key", orgRecoveryPublicKey: "OPK" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ recoveryMode: "org-key", orgRecoveryPublicKey: "OPK" });
  });

  it("rejects non-integer and negative chunk confirm indexes", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const { owner } = await createEnabledArchive(ctx, "S-bad-index");
    const token = await tokenFor(ctx.auth, owner.id);

    const alpha = await app.inject({
      method: "PUT",
      url: "/archives/S-bad-index/chunks/abc",
      headers: { authorization: `Bearer ${token}` },
      payload: { nonce: "n", size: 1 },
    });
    expect(alpha.statusCode).toBe(400);

    const negative = await app.inject({
      method: "PUT",
      url: "/archives/S-bad-index/chunks/-1",
      headers: { authorization: `Bearer ${token}` },
      payload: { nonce: "n", size: 1 },
    });
    expect(negative.statusCode).toBe(400);
  });

  it("rejects chunk confirmation on non-active archives", async () => {
    const ctx = await buildTestApp();
    app = ctx.app;
    const { owner, archive } = await createEnabledArchive(ctx, "S-confirm-complete");
    await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "k0" });
    await ctx.store.updateSessionArchiveStatus(archive.id, "complete");

    const res = await app.inject({
      method: "PUT",
      url: "/archives/S-confirm-complete/chunks/0",
      headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      payload: { nonce: "n0", size: 1 },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "bad request" });
  });

  describe("POST /archives/:sessionId/fork", () => {
    it("emits a session.fork event for a workspace member and target machine in the same workspace", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { member, workspace, machine, archive } = await createForkFixture(ctx);
      const pushed: unknown[] = [];
      ctx.shareEvents.on("session.fork", (payload) => pushed.push(payload));

      const res = await app.inject({
        method: "POST",
        url: "/archives/S-fork-source/fork",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
        payload: { targetMachineId: machine.id, newSessionId: "S-fork-new", cwd: "C:\\repo" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ newSessionId: "S-fork-new", archiveId: archive.id });
      expect(pushed).toEqual([{
        machineId: machine.id,
        event: {
          type: "session.fork",
          archiveSessionId: "S-fork-source",
          newSessionId: "S-fork-new",
          parentSessionId: "S-fork-source",
          vendor: "claude",
          cwd: "C:\\repo",
          workspaceId: workspace.id,
        },
      }]);
    });

    it("rejects fork requests from non-members", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { outsider, machine } = await createForkFixture(ctx);
      const pushed: unknown[] = [];
      ctx.shareEvents.on("session.fork", (payload) => pushed.push(payload));

      const res = await app.inject({
        method: "POST",
        url: "/archives/S-fork-source/fork",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, outsider.id)}` },
        payload: { targetMachineId: machine.id, newSessionId: "S-fork-new" },
      });

      expect(res.statusCode).toBe(403);
      expect(pushed).toEqual([]);
    });

    it("rejects target machines in a different workspace", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { member, owner } = await createForkFixture(ctx);
      const otherWorkspace = await ctx.store.createWorkspace({ name: "Other", ownerUserId: owner.id });
      const otherMachine = await ctx.store.createMachine("pk-other-target", "other-target", owner.id, otherWorkspace.id);

      const res = await app.inject({
        method: "POST",
        url: "/archives/S-fork-source/fork",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
        payload: { targetMachineId: otherMachine.id, newSessionId: "S-fork-new" },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "target machine not in archive workspace" });
    });

    it("returns 404 when the source archive does not exist", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const user = await createUser(ctx.store, "fork-missing@example.com", "Missing");

      const res = await app.inject({
        method: "POST",
        url: "/archives/S-missing/fork",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, user.id)}` },
        payload: { targetMachineId: "machine-any", newSessionId: "S-fork-new" },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "not found" });
    });

    it("rejects new session ids that collide with live sessions or existing archives", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { member, workspace, machine, owner } = await createForkFixture(ctx);
      await ctx.store.upsertSession({
        sessionId: "S-existing-live",
        machineId: machine.id,
        state: "alive" as const,
        status: "running",
        encryptedMeta: "meta",
        updatedAt: new Date().toISOString(),
      });
      await ctx.store.createSessionArchive({
        sessionId: "S-existing-archive",
        workspaceId: workspace.id,
        ownerUserId: owner.id,
        vendor: "codex",
      });

      const liveCollision = await app.inject({
        method: "POST",
        url: "/archives/S-fork-source/fork",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
        payload: { targetMachineId: machine.id, newSessionId: "S-existing-live" },
      });
      expect(liveCollision.statusCode).toBe(409);
      expect(liveCollision.json()).toEqual({ error: "newSessionId already in use" });

      const archiveCollision = await app.inject({
        method: "POST",
        url: "/archives/S-fork-source/fork",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
        payload: { targetMachineId: machine.id, newSessionId: "S-existing-archive" },
      });
      expect(archiveCollision.statusCode).toBe(409);
      expect(archiveCollision.json()).toEqual({ error: "newSessionId already in use" });
    });
  });

  describe("POST /archives/:sessionId/rotate-key", () => {
    it("lets a workspace admin rotate and emits a session.rotate-key event", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { admin, machine, archive } = await createRotateFixture(ctx);
      const pushed: unknown[] = [];
      ctx.shareEvents.on("session.rotate-key", (payload) => pushed.push(payload));

      const res = await app.inject({
        method: "POST",
        url: "/archives/S-rotate-source/rotate-key",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, admin.id)}` },
        payload: { reason: "revoke u-sharee" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ newKeyId: 1 });
      expect(await ctx.store.findSessionArchiveById(archive.id)).toMatchObject({ currentKeyId: 1 });
      expect(pushed).toEqual([{
        machineId: machine.id,
        event: {
          type: "session.rotate-key",
          sessionId: "S-rotate-source",
          archiveId: archive.id,
          newKeyId: 1,
        },
      }]);
    });

    it("lets the session owner rotate even without admin role", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { owner } = await createRotateFixture(ctx);

      const res = await app.inject({
        method: "POST",
        url: "/archives/S-rotate-source/rotate-key",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
        payload: {},
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ newKeyId: 1 });
    });

    it("rejects random workspace members and outsiders", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { member, outsider } = await createRotateFixture(ctx);

      const memberRes = await app.inject({
        method: "POST",
        url: "/archives/S-rotate-source/rotate-key",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
        payload: {},
      });
      expect(memberRes.statusCode).toBe(403);

      const outsiderRes = await app.inject({
        method: "POST",
        url: "/archives/S-rotate-source/rotate-key",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, outsider.id)}` },
        payload: {},
      });
      expect(outsiderRes.statusCode).toBe(403);
    });

    it("advances the key id on repeated rotate calls", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { admin } = await createRotateFixture(ctx);
      const token = await tokenFor(ctx.auth, admin.id);

      const first = await app.inject({
        method: "POST",
        url: "/archives/S-rotate-source/rotate-key",
        headers: { authorization: `Bearer ${token}` },
        payload: {},
      });
      const second = await app.inject({
        method: "POST",
        url: "/archives/S-rotate-source/rotate-key",
        headers: { authorization: `Bearer ${token}` },
        payload: {},
      });

      expect(first.json()).toEqual({ newKeyId: 1 });
      expect(second.json()).toEqual({ newKeyId: 2 });
    });

    it("returns 404 when the archive does not exist", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const user = await createUser(ctx.store, "rotate-missing@example.com", "Missing");

      const res = await app.inject({
        method: "POST",
        url: "/archives/S-missing/rotate-key",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, user.id)}` },
        payload: {},
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "not found" });
    });
  });

  describe("GET /archives/:sessionId/contents", () => {
    it("returns chunks + owner unwrap for the archive's owner", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { owner, workspace, archive } = await createEnabledArchive(ctx, "S-contents-owner");
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "chunk-0" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 0, nonce: "nonce-0", size: 42 });
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 1, keyId: 0, objectKey: "chunk-1" });
      await ctx.store.upsertArchiveKeyWrap({
        archiveId: archive.id,
        keyId: 0,
        recipient: "owner",
        boxed: "boxed-owner",
        nonce: "wrap-nonce",
        senderPublicKey: "sender-pub",
      });

      const res = await app.inject({
        method: "GET",
        url: "/archives/S-contents-owner/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        archive: { sessionId: "S-contents-owner", workspaceId: workspace.id, ownerUserId: owner.id },
        chunks: [{ index: 0, keyId: 0, nonce: "nonce-0", size: 42, getUrl: "https://archive.test/chunk-0?get=1" }],
        unwraps: [{ kind: "owner", boxed: "boxed-owner", nonce: "wrap-nonce", senderPublicKey: "sender-pub", keyId: 0 }],
        urlTtlSeconds: 123,
      });
    });

    it("returns chunks and owner unwraps ordered by key epoch then index", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { owner, archive } = await createEnabledArchive(ctx, "S-contents-epochs");
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "chunk-0-0" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 0, nonce: "nonce-0-0", size: 10 });
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 2, keyId: 1, objectKey: "chunk-1-2" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 2, nonce: "nonce-1-2", size: 12 });
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 1, keyId: 1, objectKey: "chunk-1-1" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 1, nonce: "nonce-1-1", size: 11 });
      await ctx.store.upsertArchiveKeyWrap({ archiveId: archive.id, keyId: 0, recipient: "owner", boxed: "boxed-0", nonce: "wrap-0", senderPublicKey: "sender-0" });
      await ctx.store.upsertArchiveKeyWrap({ archiveId: archive.id, keyId: 1, recipient: "owner", boxed: "boxed-1", nonce: "wrap-1", senderPublicKey: "sender-1" });

      const res = await app.inject({
        method: "GET",
        url: "/archives/S-contents-epochs/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        chunks: [
          { index: 0, keyId: 0, getUrl: "https://archive.test/chunk-0-0?get=1" },
          { index: 1, keyId: 1, getUrl: "https://archive.test/chunk-1-1?get=1" },
          { index: 2, keyId: 1, getUrl: "https://archive.test/chunk-1-2?get=1" },
        ],
        unwraps: [
          { kind: "owner", keyId: 0, boxed: "boxed-0" },
          { kind: "owner", keyId: 1, boxed: "boxed-1" },
        ],
      });
    });

    it("returns org unwraps to a workspace manager in org-key mode", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { owner, workspace, archive } = await createEnabledArchive(ctx, "S-org-read");
      await ctx.store.updateWorkspaceArchiveSettings({
        workspaceId: workspace.id, recoveryMode: "org-key", orgRecoveryPublicKey: "OPK",
      });
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "co" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 0, nonce: "no", size: 7 });
      await ctx.store.upsertArchiveKeyWrap({
        archiveId: archive.id, keyId: 0, recipient: "org",
        boxed: "boxed-org", nonce: "wrap-org", senderPublicKey: "org-sender",
      });

      // An admin, not the archive's owner: mechanism C is exactly the break-glass case.
      const admin = await createUser(ctx.store, "org-admin@example.com", "Admin");
      await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: admin.id, role: "admin" });

      const res = await app.inject({
        method: "GET",
        url: "/archives/S-org-read/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, admin.id)}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().unwraps).toMatchObject([{ kind: "org", keyId: 0, boxed: "boxed-org" }]);

      // A plain member gets nothing to unwrap with, even though they can read metadata.
      const member = await createUser(ctx.store, "org-member@example.com", "Member");
      await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: member.id, role: "member" });
      const asMember = await app.inject({
        method: "GET",
        url: "/archives/S-org-read/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, member.id)}` },
      });
      expect(asMember.json().unwraps).toEqual([]);
      void owner;
    });

    it("returns one grant unwrap per epoch the chunks span", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const owner = await createUser(ctx.store, "epoch-grants@example.com", "Owner");
      const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
      await ctx.store.setUserRecoveryKey({ userId: owner.id, recoveryPublicKey: "UPK", recoveryCodeWrap: "{}" });
      const machine = await ctx.store.createMachine("pk-epoch", "epoch-box", owner.id, workspace.id);
      const archive = await ctx.store.createSessionArchive({
        sessionId: "S-epoch-grants", workspaceId: workspace.id, ownerUserId: owner.id,
        vendor: "claude", machineId: machine.id,
      });

      // Chunks written across a rotation: epoch 0 then epoch 1.
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "c0" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 0, nonce: "n0", size: 10 });
      await ctx.store.incrementArchiveKeyId(archive.id);
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 1, keyId: 1, objectKey: "c1" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 1, nonce: "n1", size: 20 });

      // The reader held the key across the rotation, so holds a grant for each epoch.
      for (const keyId of [0, 1]) {
        await ctx.store.upsertKeyGrant({
          scope: "session", machineId: machine.id, sessionId: "S-epoch-grants",
          granteeUserId: owner.id, keyId,
          boxedKey: `boxed-${keyId}`, nonce: `n-${keyId}`, senderPublicKey: "sender",
        });
      }

      const res = await app.inject({
        method: "GET",
        url: `/archives/S-epoch-grants/contents?grantMachineId=${machine.id}&grantSessionId=S-epoch-grants`,
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      });

      expect(res.statusCode).toBe(200);
      // Both epochs, so the whole transcript is decryptable - not just the newest.
      expect(res.json().unwraps).toMatchObject([
        { kind: "grant", keyId: 0, boxed: "boxed-0" },
        { kind: "grant", keyId: 1, boxed: "boxed-1" },
      ]);
    });

    it("returns a selected fork grant unwrap for the target machine and new session id", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { owner, workspace, archive } = await createEnabledArchive(ctx, "S-contents-fork-grant");
      const targetMachine = await ctx.store.createMachine("pk-fork-target", "fork-target", owner.id, workspace.id);
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "chunk-fork" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 0, nonce: "nonce-fork", size: 42 });
      await ctx.store.upsertArchiveKeyWrap({
        archiveId: archive.id,
        keyId: 0,
        recipient: "owner",
        boxed: "boxed-owner",
        nonce: "wrap-owner",
        senderPublicKey: "owner-sender",
      });
      await ctx.store.upsertKeyGrant({
        scope: "session",
        machineId: targetMachine.id,
        sessionId: "S-fork-new",
        granteeUserId: owner.id,
        boxedKey: "boxed-fork-grant",
        nonce: "fork-grant-nonce",
        senderPublicKey: "fork-grant-sender",
      });

      const res = await app.inject({
        method: "GET",
        url: `/archives/S-contents-fork-grant/contents?grantMachineId=${targetMachine.id}&grantSessionId=S-fork-new`,
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        chunks: [{ index: 0, keyId: 0, nonce: "nonce-fork", size: 42, getUrl: "https://archive.test/chunk-fork?get=1" }],
        unwraps: [{ kind: "grant", boxed: "boxed-fork-grant", nonce: "fork-grant-nonce", senderPublicKey: "fork-grant-sender", keyId: 0 }],
      });
    });

    it("returns chunks + grant unwrap for a shared device", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { workspace, archive } = await createEnabledArchive(ctx, "S-contents-grant");
      const sharee = await createUser(ctx.store, "contents-sharee@example.com", "Sharee");
      await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: sharee.id, role: "viewer" });
      await ctx.store.upsertSession({
        sessionId: "S-contents-grant",
        machineId: "machine-1",
        state: "alive" as const,
        status: "ended",
        encryptedMeta: "meta",
        updatedAt: new Date().toISOString(),
      });
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 2, keyId: 0, objectKey: "chunk-grant" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 2, nonce: "nonce-grant", size: 64 });
      await ctx.store.upsertKeyGrant({
        scope: "session",
        machineId: "machine-1",
        sessionId: "S-contents-grant",
        granteeUserId: sharee.id,
        boxedKey: "boxed-grant",
        nonce: "grant-nonce",
        senderPublicKey: "grant-sender",
      });

      const res = await app.inject({
        method: "GET",
        url: "/archives/S-contents-grant/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, sharee.id)}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        chunks: [{ index: 2, keyId: 0, nonce: "nonce-grant", size: 64, getUrl: "https://archive.test/chunk-grant?get=1" }],
        unwraps: [{ kind: "grant", boxed: "boxed-grant", nonce: "grant-nonce", senderPublicKey: "grant-sender", keyId: 0 }],
      });
    });

    it("returns grant unwrap after the live session row is removed when the archive has machineId", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const owner = await createUser(ctx.store, "contents-gc-owner@example.com", "Owner");
      const sharee = await createUser(ctx.store, "contents-gc-sharee@example.com", "Sharee");
      const workspace = await ctx.store.createWorkspace({ name: "Core", ownerUserId: owner.id });
      await ctx.store.updateWorkspaceArchiveSettings({ workspaceId: workspace.id, archiveEnabled: true });
      await ctx.store.setUserRecoveryKey({ userId: owner.id, recoveryPublicKey: "UPK", recoveryCodeWrap: "{}" });
      await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: sharee.id, role: "viewer" });
      await ctx.store.upsertSession({
        sessionId: "S-contents-gc",
        machineId: "machine-gc",
        state: "alive" as const,
        status: "ended",
        encryptedMeta: "meta",
        updatedAt: new Date().toISOString(),
      });

      const created = await app.inject({
        method: "POST",
        url: "/archives",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
        payload: {
          sessionId: "S-contents-gc",
          workspaceId: workspace.id,
          ownerUserId: owner.id,
          vendor: "claude",
          machineId: "machine-gc",
        },
      });
      expect(created.statusCode).toBe(200);
      expect(created.json()).toMatchObject({ sessionId: "S-contents-gc", machineId: "machine-gc" });

      const archive = await ctx.store.findSessionArchive("S-contents-gc");
      expect(archive).not.toBeNull();
      await ctx.store.registerArchiveChunk({ archiveId: archive!.id, index: 0, keyId: 0, objectKey: "chunk-gc" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive!.id, index: 0, nonce: "nonce-gc", size: 12 });
      await ctx.store.upsertKeyGrant({
        scope: "session",
        machineId: "machine-gc",
        sessionId: "S-contents-gc",
        granteeUserId: sharee.id,
        boxedKey: "boxed-gc",
        nonce: "grant-nonce-gc",
        senderPublicKey: "grant-sender-gc",
      });
      await ctx.store.removeSession("S-contents-gc");
      expect(await ctx.store.findSession("S-contents-gc")).toBeNull();

      const res = await app.inject({
        method: "GET",
        url: "/archives/S-contents-gc/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, sharee.id)}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        chunks: [{ index: 0, keyId: 0, nonce: "nonce-gc", size: 12, getUrl: "https://archive.test/chunk-gc?get=1" }],
        unwraps: [{ kind: "grant", boxed: "boxed-gc", nonce: "grant-nonce-gc", senderPublicKey: "grant-sender-gc", keyId: 0 }],
      });
    });

    it("returns unwraps=[] when caller has viewer role but no key material", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const { workspace, archive } = await createEnabledArchive(ctx, "S-contents-no-key");
      const viewer = await createUser(ctx.store, "contents-viewer@example.com", "Viewer");
      await ctx.store.upsertWorkspaceMember({ workspaceId: workspace.id, userId: viewer.id, role: "viewer" });
      await ctx.store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "chunk-viewer" });
      await ctx.store.confirmArchiveChunk({ archiveId: archive.id, index: 0, nonce: "nonce-viewer", size: 7 });

      const res = await app.inject({
        method: "GET",
        url: "/archives/S-contents-no-key/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, viewer.id)}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        chunks: [{ index: 0, keyId: 0, nonce: "nonce-viewer", size: 7, getUrl: "https://archive.test/chunk-viewer?get=1" }],
        unwraps: [],
      });
    });

    it("returns 403 to a non-member of the workspace", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      await createEnabledArchive(ctx, "S-contents-denied");
      const outsider = await createUser(ctx.store, "contents-outsider@example.com", "Outsider");

      const res = await app.inject({
        method: "GET",
        url: "/archives/S-contents-denied/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, outsider.id)}` },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "forbidden" });
    });

    it("returns 404 when the archive does not exist", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const owner = await createUser(ctx.store, "contents-missing@example.com", "Missing");

      const res = await app.inject({
        method: "GET",
        url: "/archives/S-missing/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "not found" });
    });

    it("returns 409 when storage is unconfigured", async () => {
      const ctx = await buildTestApp(null);
      app = ctx.app;
      const { owner } = await createEnabledArchive(ctx, "S-contents-no-storage");

      const res = await app.inject({
        method: "GET",
        url: "/archives/S-contents-no-storage/contents",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: "archive storage not configured" });
    });
  });

  describe("writer lease (F1)", () => {
    const LEASE_A = { fenceEpoch: 1, writerId: "w-a" };
    const LEASE_B = { fenceEpoch: 2, writerId: "w-b" };

    /** Every archive-mutating route, with a body that succeeds when the lease is valid. */
    const mutations = (sessionId: string) => [
      { name: "chunk register", method: "POST" as const, url: `/archives/${sessionId}/chunks`, payload: { index: 0 } },
      { name: "chunk confirm", method: "PUT" as const, url: `/archives/${sessionId}/chunks/0`, payload: { nonce: "n", size: 4 } },
      { name: "rotate key", method: "POST" as const, url: `/archives/${sessionId}/rotate-key`, payload: { reason: "resume" } },
      { name: "key wrap", method: "POST" as const, url: `/archives/${sessionId}/keywraps`, payload: keyWrapPayload("owner") },
      { name: "status patch", method: "PATCH" as const, url: `/archives/${sessionId}`, payload: { status: "complete" } },
    ];

    it("refuses every archive-mutating route from a stale lease", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-stale");
      // A restarted daemon on the same identity claimed a higher epoch over its
      // machine-authenticated uplink.
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_B, now: 100 });

      for (const mutation of mutations("S-stale")) {
        const res = await app.inject({
          method: mutation.method, url: mutation.url, headers: fx.headers,
          payload: { ...mutation.payload, ...LEASE_A },
        });
        expect(res.statusCode, mutation.name).toBe(409);
        expect(res.json(), mutation.name).toMatchObject({ code: "identity_fenced" });
      }
      // Nothing the loser sent reached the archive.
      expect(await ctx.store.listArchiveChunks(fx.archive.id)).toEqual([]);
      expect(await ctx.store.listArchiveKeyWraps(fx.archive.id)).toEqual([]);
      expect(await ctx.store.findSessionArchiveById(fx.archive.id)).toMatchObject({ status: "active", currentKeyId: 0 });
    });

    it("hands writes to the highest lease and locks the previous holder out", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-failover");
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_A, now: 100 });

      // A writes while it holds the lease.
      const beforeFailover = await app.inject({
        method: "POST", url: "/archives/S-failover/chunks", headers: fx.headers,
        payload: { index: 0, ...LEASE_A },
      });
      expect(beforeFailover.statusCode).toBe(200);

      // The daemon restarts (or a second host starts) and claims a higher epoch.
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_B, now: 200 });

      const afterFailover = await app.inject({
        method: "POST", url: "/archives/S-failover/chunks", headers: fx.headers,
        payload: { index: 1, ...LEASE_A },
      });
      expect(afterFailover.statusCode).toBe(409);
      expect(afterFailover.json()).toMatchObject({ code: "identity_fenced" });

      // The new holder writes normally: failover is automatic, not an outage.
      const winner = await app.inject({
        method: "POST", url: "/archives/S-failover/chunks", headers: fx.headers,
        payload: { index: 1, ...LEASE_B },
      });
      expect(winner.statusCode).toBe(200);
    });

    it("keeps admitting a reconnecting daemon presenting the lease it already holds", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-reconnect");
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_A, now: 100 });
      // Socket died uncleanly; the same process reconnects with the identical lease.
      const reclaim = await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_A, now: 200 });
      expect(reclaim).toMatchObject({ outcome: "held" });

      for (const mutation of mutations("S-reconnect")) {
        const res = await app.inject({
          method: mutation.method, url: mutation.url, headers: fx.headers,
          payload: { ...mutation.payload, ...LEASE_A },
        });
        expect(res.statusCode, mutation.name).toBe(200);
      }
      expect((await ctx.store.getMachineFence(fx.machine.id))!.conflictCount).toBe(0);
    });

    it("refuses a data write from a lease the relay has never seen claimed", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-early");
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_A, now: 100 });

      // A bigger number is not proof of anything: only a claim over the machine-
      // authenticated uplink moves the mark. Otherwise a host whose uplink is partitioned
      // (or any holder of the owning user's token) could write alongside the real holder.
      const early = await app.inject({
        method: "POST", url: "/archives/S-early/chunks", headers: fx.headers,
        payload: { index: 0, ...LEASE_B },
      });
      expect(early.statusCode).toBe(409);
      expect(early.json()).toMatchObject({ code: "lease_not_established" });
      // Retryable, not a fence: no conflict recorded, and the mark is untouched.
      expect(await ctx.store.getMachineFence(fx.machine.id)).toMatchObject({
        fenceEpoch: 1, writerId: "w-a", conflictCount: 0,
      });
      expect(await ctx.store.listArchiveChunks(fx.archive.id)).toEqual([]);
    });

    it("archives normally while no daemon has ever claimed the identity", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-unclaimed");
      // A daemon whose uplink cannot connect (websocket blocked, say) still holds a locally
      // minted lease. With no holder on record there is nothing to fence it against, so it
      // keeps archiving exactly as it did before F1.
      const res = await app.inject({
        method: "POST", url: "/archives/S-unclaimed/chunks", headers: fx.headers,
        payload: { index: 0, ...LEASE_B },
      });
      expect(res.statusCode).toBe(200);
      expect(await ctx.store.getMachineFence(fx.machine.id)).toMatchObject({ fenceEpoch: 0, conflictCount: 0 });
    });

    it("refuses a chunk write whose writer id is not the holder, even at the right epoch", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-guess");
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, fenceEpoch: 1, writerId: "w-secret", now: 100 });

      const guess = await app.inject({
        method: "POST", url: "/archives/S-guess/chunks", headers: fx.headers,
        payload: { index: 0, fenceEpoch: 1, writerId: "w-guessed" },
      });
      expect(guess.statusCode).toBe(409);
      expect(guess.json()).toMatchObject({ code: "identity_fenced" });
      // Omitting the writer id is not a way around it either.
      const omitted = await app.inject({
        method: "POST", url: "/archives/S-guess/chunks", headers: fx.headers,
        payload: { index: 0, fenceEpoch: 1 },
      });
      expect(omitted.statusCode).toBe(409);
      expect(await ctx.store.listArchiveChunks(fx.archive.id)).toEqual([]);
    });

    it("refuses an unfenced chunk write once a daemon holds the lease", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-unfenced");
      const before = await app.inject({
        method: "POST", url: "/archives/S-unfenced/chunks", headers: fx.headers, payload: { index: 0 },
      });
      expect(before.statusCode).toBe(200); // pre-F1 daemon, nothing has claimed yet

      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_A, now: 100 });
      const after = await app.inject({
        method: "POST", url: "/archives/S-unfenced/chunks", headers: fx.headers, payload: { index: 1 },
      });
      expect(after.statusCode).toBe(409);
      expect(after.json()).toMatchObject({ code: "lease_not_established" });
      // Not attributed to a duplicate host: an upgraded relay in front of an older daemon
      // looks the same, and a false alarm would make the operator signal useless.
      expect((await ctx.store.getMachineFence(fx.machine.id))!.conflictCount).toBe(0);
    });

    it("still lets a user device with no lease rotate a key", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-device");
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_A, now: 100 });

      // Revocation-driven rotation is initiated by a user device, which holds no lease.
      const rotate = await app.inject({
        method: "POST", url: "/archives/S-device/rotate-key", headers: fx.headers, payload: { reason: "revocation" },
      });
      expect(rotate.statusCode).toBe(200);
      expect(rotate.json()).toEqual({ newKeyId: 1 });
    });

    it("stamps the holder's fence epoch into the object key a superseded writer holds a URL for", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-epoch-key");
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_A, now: 100 });

      // A registers index 0 while it holds the lease and pockets a presigned PUT.
      const a = await app.inject({
        method: "POST", url: "/archives/S-epoch-key/chunks", headers: fx.headers,
        payload: { index: 0, ...LEASE_A },
      });
      expect(a.statusCode).toBe(200);

      // A loses the lease to B, which registers the same slot before A's URL expires.
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_B, now: 200 });
      const b = await app.inject({
        method: "POST", url: "/archives/S-epoch-key/chunks", headers: fx.headers,
        payload: { index: 0, ...LEASE_B },
      });
      expect(b.statusCode).toBe(200);

      // A presigned PUT stays valid for the whole TTL no matter what the fence says, so
      // if both writers resolved one key A's late upload would land on the ciphertext B's
      // row points at - and refusing A's confirm would not undo the object write. The
      // holder's epoch in the key is what makes the holder's object unaddressable to A.
      expect(a.json().objectKey).not.toBe(b.json().objectKey);
      expect(a.json().objectKey).toBe(`ws/${fx.workspace.id}/sess/S-epoch-key/0-e1-0.bin`);
      expect(b.json().objectKey).toBe(`ws/${fx.workspace.id}/sess/S-epoch-key/0-e2-0.bin`);
      expect(a.json().putUrl).toContain("0-e1-0.bin");
      expect(b.json().putUrl).toContain("0-e2-0.bin");
      // The slot references the holder's object, so A's late bytes land somewhere nothing
      // reads. (A's *registration* racing inside the window between the lease check and
      // this transaction is a separate, pre-existing hole: the chunk row carries no epoch,
      // so the re-stamp cannot be compared against the fence in one transaction.)
      expect(await ctx.store.listArchiveChunks(fx.archive.id)).toMatchObject([
        { index: 0, keyId: 0, objectKey: `ws/${fx.workspace.id}/sess/S-epoch-key/0-e2-0.bin` },
      ]);
    });

    it("keeps the pre-F1 key shape for an archive with no resolvable machine fence", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      // No machineId on the archive and no live session row, so the lease check fails open
      // exactly as it did before F1. Stamping an epoch here would churn keys for archives
      // that have no fence to be superseded by.
      const { owner, workspace } = await createEnabledArchive(ctx, "S-legacy-key");
      const res = await app.inject({
        method: "POST", url: "/archives/S-legacy-key/chunks",
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, owner.id)}` },
        payload: { index: 4 },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().objectKey).toBe(`ws/${workspace.id}/sess/S-legacy-key/0-4.bin`);
    });

    it("makes duplicate identity use visible to the machine owner", async () => {
      const ctx = await buildTestApp();
      app = ctx.app;
      const fx = await createFencedFixture(ctx, "S-visible");
      await ctx.store.claimMachineFence({ machineId: fx.machine.id, ...LEASE_B, now: 100 });

      const clean = await app.inject({ method: "GET", url: `/machines/${fx.machine.id}/fence`, headers: fx.headers });
      expect(clean.statusCode).toBe(200);
      expect(clean.json()).toMatchObject({ machineId: fx.machine.id, fenceEpoch: 2, writerId: "w-b", conflictCount: 0 });

      await app.inject({
        method: "POST", url: "/archives/S-visible/chunks", headers: fx.headers, payload: { index: 0, ...LEASE_A },
      });

      const dirty = await app.inject({ method: "GET", url: `/machines/${fx.machine.id}/fence`, headers: fx.headers });
      expect(dirty.json()).toMatchObject({ machineId: fx.machine.id, fenceEpoch: 2, conflictCount: 1 });
      expect(dirty.json().conflictAt).toEqual(expect.any(Number));

      // Not readable by an unrelated user.
      const outsider = await createUser(ctx.store, "fence-outsider@example.com", "Outsider");
      const denied = await app.inject({
        method: "GET", url: `/machines/${fx.machine.id}/fence`,
        headers: { authorization: `Bearer ${await tokenFor(ctx.auth, outsider.id)}` },
      });
      expect(denied.statusCode).toBe(401);
    });
  });
});
