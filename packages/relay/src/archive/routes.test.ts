import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { RelayAuth } from "../auth.js";
import { InMemoryPresenceTracker } from "../presence.js";
import { InMemoryRelayStore } from "../store.js";
import { NullArchiveStorage } from "./s3.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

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
}> {
  const store = new InMemoryRelayStore();
  const auth = new RelayAuth(SECRET);
  const app = await buildApp({
    store,
    auth,
    archive: archive ?? undefined,
    presence: new InMemoryPresenceTracker(),
    online: new Set(),
    capabilities: new Map(),
    inviteTtlMs: 900_000,
  });
  return { app, store, auth };
}

async function tokenFor(auth: RelayAuth, userId: string): Promise<string> {
  return auth.issueToken({ kind: "user", id: userId });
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
      payload: { index: 7, keyId: 0 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      index: 7,
      objectKey: `ws/${workspace.id}/sess/S-chunk/0-7.bin`,
      ttlSeconds: 123,
    });
    expect(res.json().putUrl).toContain(`ws/${workspace.id}/sess/S-chunk/0-7.bin`);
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
    expect(denied.statusCode).toBe(403);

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
});
