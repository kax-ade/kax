import { MAX_DOCUMENT_BYTES, MAX_CONVERSATION_BYTES, MAX_CHECK_BYTES, MAX_OPERATION_BYTES, MAX_IDEAS, MAX_IMAGE_BYTES, MAX_REFERENCES, type Idea } from "@cadre/game-ideas-plugin/model";

export type StoredIdea = { idea: Idea; images: Record<string, Uint8Array> };
export const MAX_IDEA_ERROR_CHARS = 512;
export interface IdeasRepository {
  list(scope: string): Promise<Pick<Idea, "id" | "title" | "engine">[]>;
  read(scope: string, id: string): Promise<StoredIdea | undefined>;
  remove(scope: string, id: string, expected: number): Promise<void>;
  update(scope: string, id: string, expected: number | undefined, mutate: (current: StoredIdea | undefined) => StoredIdea): Promise<StoredIdea>;
}

export function validateStoredIdea(document: StoredIdea): void {
  const { check, pending, pendingUntil, error, handover, handoverHistory, revision, retryMessageId, replyReserveBytes, ...conversation } = document.idea, encoder = new TextEncoder();
  const operation = { pending, pendingUntil, handover, handoverHistory, revision, retryMessageId, replyReserveBytes };
  if ((replyReserveBytes !== undefined && (!Number.isSafeInteger(replyReserveBytes) || replyReserveBytes < 0))
    || encoder.encode(JSON.stringify(conversation)).length + (replyReserveBytes ?? 0) > MAX_CONVERSATION_BYTES
    || (check && encoder.encode(JSON.stringify(check)).length > MAX_CHECK_BYTES)
    || encoder.encode(JSON.stringify({ ...operation, error })).length > MAX_OPERATION_BYTES
    // Leave space for a terminal error, escaped at six bytes per code unit, and revision growth.
    || ((pending || handover?.status === "writing") && encoder.encode(JSON.stringify({ ...operation, error: "\u0001".repeat(MAX_IDEA_ERROR_CHARS) })).length + 32 > MAX_OPERATION_BYTES)
    || encoder.encode(JSON.stringify(document.idea)).length > MAX_DOCUMENT_BYTES) throw new Error("This idea has reached its saved-text limit. Keep further discussion in its game chat.");
  if (document.idea.references.length > MAX_REFERENCES || Object.values(document.images).some(bytes => bytes.byteLength > MAX_IMAGE_BYTES)
    || Object.keys(document.images).length !== document.idea.references.length
    || document.idea.references.some(ref => document.images[ref.id]?.byteLength !== ref.size)) throw new Error("Reference storage is incomplete or exceeds its bounds.");
}

/** Metadata is separate so opening the list never loads every saved image into memory. */
export class IndexedIdeasRepository implements IdeasRepository {
  private database?: Promise<IDBDatabase>;
  private db(): Promise<IDBDatabase> {
    return this.database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("cadre.game-ideas", 1);
      request.onupgradeneeded = () => { request.result.createObjectStore("ideas"); request.result.createObjectStore("summaries"); };
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => { database.close(); this.database = undefined; };
        resolve(database);
      };
      request.onerror = request.onblocked = () => { this.database = undefined; reject(new Error("Idea storage is unavailable or busy. Your original idea has not been replaced.")); };
    });
  }
  private range(scope: string) { return IDBKeyRange.bound(`${scope}\0`, `${scope}\0\uffff`); }
  async list(scope: string): Promise<Pick<Idea, "id" | "title" | "engine">[]> {
    const database = await this.db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction("summaries", "readonly"), request = tx.objectStore("summaries").getAll(this.range(scope));
      tx.oncomplete = () => resolve(request.result as Pick<Idea, "id" | "title" | "engine">[]);
      tx.onabort = tx.onerror = () => reject(new Error("Could not read the saved idea list."));
    });
  }
  async read(scope: string, id: string): Promise<StoredIdea | undefined> {
    const database = await this.db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction("ideas", "readonly"), request = tx.objectStore("ideas").get(`${scope}\0${id}`);
      tx.oncomplete = () => resolve(request.result as StoredIdea | undefined);
      tx.onabort = tx.onerror = () => reject(new Error("Could not read the saved idea."));
    });
  }
  async remove(scope: string, id: string, expected: number): Promise<void> {
    const database = await this.db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(["ideas", "summaries"], "readwrite"), store = tx.objectStore("ideas"), key = `${scope}\0${id}`;
      const request = store.get(key); let failure: unknown;
      request.onsuccess = () => {
        try {
          const document = request.result as StoredIdea | undefined;
          if (!document || document.idea.revision !== expected) throw new Error("This idea changed. Reopen it before deleting.");
          if (document.idea.pending || document.idea.handover?.status === "writing") throw new Error("Wait for this idea's current operation before deleting it.");
          store.delete(key); tx.objectStore("summaries").delete(key);
        } catch (error) { failure = error; tx.abort(); }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(failure ?? new Error("Could not delete this saved idea."));
    });
  }
  async update(scope: string, id: string, expected: number | undefined, mutate: (current: StoredIdea | undefined) => StoredIdea): Promise<StoredIdea> {
    const database = await this.db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(["ideas", "summaries"], "readwrite"), store = tx.objectStore("ideas"), summaries = tx.objectStore("summaries");
      const key = `${scope}\0${id}`, request = store.get(key), count = summaries.count(this.range(scope));
      let output: StoredIdea | undefined, failure: unknown;
      request.onsuccess = () => {
        // Both requests are queued before this callback. Delay mutation until count is ready.
        count.onsuccess = () => {
          try {
            const current = request.result as StoredIdea | undefined;
            if (current && (expected === undefined || current.idea.revision !== expected)) throw new Error("This idea changed in another tab. Reopen it before editing.");
            if (!current && expected !== undefined) throw new Error("This idea no longer exists.");
            if (!current && count.result >= MAX_IDEAS) throw new Error(`The saved idea limit is ${MAX_IDEAS}. Continue an existing idea.`);
            output = mutate(current); output.idea.revision = (current?.idea.revision ?? -1) + 1;
            validateStoredIdea(output);
            store.put(output, key);
            summaries.put({ id: output.idea.id, title: output.idea.title, engine: output.idea.engine }, key);
          } catch (error) { failure = error; tx.abort(); }
        };
      };
      tx.oncomplete = () => output ? resolve(output) : reject(new Error("Idea storage did not accept the update."));
      tx.onabort = tx.onerror = () => reject(failure ?? new Error("Could not save this idea. The previous saved version is retained."));
    });
  }
}
