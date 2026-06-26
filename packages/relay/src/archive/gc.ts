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

export async function sweepExpiredArchives(_store: RelayStore, _storage: ArchiveStorage | undefined): Promise<number> {
  // Full retention deletion needs workspace enumeration and is wired with the cron in a later phase.
  let deleted = 0;
  return deleted;
}
