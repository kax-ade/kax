import type { RelayStore } from "../store.js";
import type { ArchiveStorage } from "./s3.js";

export interface GcOptions {
  unconfirmedTtlMs: number;
  retentionScanLimit?: number;
}

export async function sweepUnconfirmedChunks(store: RelayStore, storage: ArchiveStorage | undefined, opts: GcOptions): Promise<number> {
  const cutoff = Date.now() - opts.unconfirmedTtlMs;
  const stale = await store.listUnconfirmedChunksOlderThan(cutoff);
  let deleted = 0;
  for (const chunk of stale) {
    if (storage !== undefined) {
      try {
        await storage.deleteObject(chunk.objectKey);
      } catch {
        // tolerate already-gone objects
      }
    }
    if (await store.deleteArchiveChunk(chunk.archiveId, chunk.index)) deleted += 1;
  }
  return deleted;
}

/**
 * Deletes archives whose workspace retention window has elapsed, measured from the
 * archive's last update so an active session is never swept out from under itself.
 * Returns the number of archives removed.
 */
export async function sweepExpiredArchives(
  store: RelayStore,
  storage: ArchiveStorage | undefined,
  now: () => number = Date.now,
): Promise<number> {
  const workspaces = await store.listWorkspacesWithArchiveRetention();
  let deleted = 0;
  for (const workspace of workspaces) {
    const retentionDays = workspace.archiveRetentionDays ?? 0;
    if (retentionDays <= 0) continue;
    const cutoff = now() - retentionDays * 24 * 60 * 60 * 1000;
    for (const archive of await store.listSessionArchivesByWorkspace(workspace.id)) {
      if (archive.updatedAt > cutoff) continue;
      // Objects first: a surviving row with missing ciphertext is worse than an
      // orphaned object, which the next sweep would not find but storage lifecycle can.
      for (const chunk of await store.listArchiveChunks(archive.id)) {
        if (storage !== undefined) {
          try {
            await storage.deleteObject(chunk.objectKey);
          } catch {
            // tolerate already-gone objects
          }
        }
        await store.deleteArchiveChunk(archive.id, chunk.index);
      }
      if (await store.deleteSessionArchive(archive.id)) deleted += 1;
    }
  }
  return deleted;
}
