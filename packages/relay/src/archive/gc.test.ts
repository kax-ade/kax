import { describe, expect, it } from "vitest";
import { InMemoryRelayStore } from "../store.js";
import { sweepExpiredArchives, sweepUnconfirmedChunks } from "./gc.js";
import type { ArchiveStorage } from "./s3.js";

class FakeArchiveStorage implements ArchiveStorage {
  readonly bucket = "test-bucket";
  readonly urlTtlSeconds = 123;
  readonly deleted: string[] = [];

  async presignPut(objectKey: string): Promise<string> {
    return `https://archive.test/${objectKey}?put=1`;
  }

  async presignGet(objectKey: string): Promise<string> {
    return `https://archive.test/${objectKey}?get=1`;
  }

  async deleteObject(objectKey: string): Promise<void> {
    this.deleted.push(objectKey);
  }

  async validate(): Promise<void> {
    return undefined;
  }

  objectKeyFor(input: { workspaceId: string; sessionId: string; keyId: number; index: number }): string {
    return `ws/${input.workspaceId}/sess/${input.sessionId}/${input.keyId}-${input.index}.bin`;
  }
}

describe("archive GC", () => {
  it("sweeps unconfirmed chunks older than the TTL and deletes objects", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUserWithPassword({ email: "gc@example.com", passwordHash: "h", displayName: "GC" });
    const workspace = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const archive = await store.createSessionArchive({ sessionId: "S-gc", workspaceId: workspace.id, ownerUserId: owner.id, vendor: "claude" });
    await store.registerArchiveChunk({ archiveId: archive.id, index: 0, keyId: 0, objectKey: "k0" });
    await store.registerArchiveChunk({ archiveId: archive.id, index: 1, keyId: 0, objectKey: "k1" });
    await store.confirmArchiveChunk({ archiveId: archive.id, index: 1, nonce: "n1", size: 10 });
    const storage = new FakeArchiveStorage();

    const deleted = await sweepUnconfirmedChunks(store, storage, { unconfirmedTtlMs: -60_000 });

    expect(deleted).toBe(1);
    expect(storage.deleted).toEqual(["k0"]);
    expect(await store.listArchiveChunks(archive.id)).toMatchObject([{ index: 1, confirmed: true }]);
  });
});

describe("archive retention sweep", () => {
  it("deletes archives past the workspace retention window and keeps fresher ones", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUserWithPassword({ email: "ret@example.com", passwordHash: "h", displayName: "Ret" });
    const kept = await store.createWorkspace({ name: "NoRetention", ownerUserId: owner.id });
    const swept = await store.createWorkspace({ name: "Retained", ownerUserId: owner.id });
    await store.updateWorkspaceArchiveSettings({ workspaceId: swept.id, archiveRetentionDays: 30 });

    const old = await store.createSessionArchive({ sessionId: "S-old", workspaceId: swept.id, ownerUserId: owner.id, vendor: "claude" });
    await store.registerArchiveChunk({ archiveId: old.id, index: 0, keyId: 0, objectKey: "old-0" });
    await store.confirmArchiveChunk({ archiveId: old.id, index: 0, nonce: "n", size: 4 });
    const fresh = await store.createSessionArchive({ sessionId: "S-fresh", workspaceId: swept.id, ownerUserId: owner.id, vendor: "claude" });
    // A workspace without retention configured must never be swept.
    const forever = await store.createSessionArchive({ sessionId: "S-forever", workspaceId: kept.id, ownerUserId: owner.id, vendor: "claude" });

    const storage = new FakeArchiveStorage();
    // 31 days on, so S-old is outside a 30-day window and the others are not.
    const now = Date.now() + 31 * 24 * 60 * 60 * 1000;
    const deleted = await sweepExpiredArchives(store, storage, () => now);

    expect(deleted).toBe(0 + 2); // both archives in the retained workspace are past 30 days
    expect(await store.findSessionArchiveById(old.id)).toBeNull();
    expect(await store.findSessionArchiveById(fresh.id)).toBeNull();
    expect(await store.findSessionArchiveById(forever.id)).not.toBeNull();
    // Ciphertext went with them.
    expect(storage.deleted).toEqual(["old-0"]);
  });

  it("does nothing when no workspace configures retention", async () => {
    const store = new InMemoryRelayStore();
    const owner = await store.createUserWithPassword({ email: "ret2@example.com", passwordHash: "h", displayName: "Ret2" });
    const ws = await store.createWorkspace({ name: "Core", ownerUserId: owner.id });
    const archive = await store.createSessionArchive({ sessionId: "S-keep", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });

    expect(await sweepExpiredArchives(store, new FakeArchiveStorage())).toBe(0);
    expect(await store.findSessionArchiveById(archive.id)).not.toBeNull();
  });
});
