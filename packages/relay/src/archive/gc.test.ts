import { describe, expect, it } from "vitest";
import { InMemoryRelayStore } from "../store.js";
import { sweepUnconfirmedChunks } from "./gc.js";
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
