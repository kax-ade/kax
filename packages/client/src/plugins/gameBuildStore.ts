import { MAX_LIBRARY_BYTES, emptyLibrary, type Library } from "@cadre/game-build-plugin/model";
export interface BuildRepository {
  read(scope: string): Promise<Library>;
  update(scope: string, expected: number, mutate: (library: Library) => void, signal?: AbortSignal): Promise<Library>;
}
/** The host origin owns durable data; an opaque plugin frame never owns its own storage. */
export class IndexedBuildRepository implements BuildRepository {
  private database?: Promise<IDBDatabase>;
  private db(): Promise<IDBDatabase> {
    return this.database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("cadre.game-build", 1);
      request.onupgradeneeded = () => { request.result.createObjectStore("libraries"); };
      request.onsuccess = () => {
        const db = request.result; db.onversionchange = () => { db.close(); this.database = undefined; }; resolve(db);
      };
      request.onerror = request.onblocked = () => { this.database = undefined; reject(new Error("Build library storage is unavailable. Your saved content has not been replaced.")); };
    });
  }
  async read(scope: string): Promise<Library> {
    const db = await this.db();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("libraries", "readonly"), request = tx.objectStore("libraries").get(scope);
      tx.oncomplete = () => resolve((request.result as Library | undefined) ?? emptyLibrary());
      tx.onabort = tx.onerror = () => reject(new Error("Could not read your build library."));
    });
  }
  async update(scope: string, expected: number, mutate: (library: Library) => void, signal?: AbortSignal): Promise<Library> {
    signal?.throwIfAborted();
    const db = await this.db();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("libraries", "readwrite"), store = tx.objectStore("libraries"), request = store.get(scope);
      let result: Library | undefined, failure: unknown;
      const cancel = () => {
        failure = new Error("The library action was cancelled. Its previous saved version is retained if the transaction was still pending.");
        try { tx.abort(); } catch { /* A transaction already committed cannot be rolled back. */ }
      };
      signal?.addEventListener("abort", cancel, { once: true });
      const settled = () => signal?.removeEventListener("abort", cancel);
      request.onsuccess = () => {
        try {
          signal?.throwIfAborted();
          result = (request.result as Library | undefined) ?? emptyLibrary();
          if (result.revision !== expected) throw new Error("The library changed in another tab. Reload it before saving; your edits are kept in this tab.");
          mutate(result); result.revision++;
          if (new TextEncoder().encode(JSON.stringify(result)).length > MAX_LIBRARY_BYTES) throw new Error("Your build library reached 4 MiB. Export a backup before removing old snapshots or items.");
          store.put(result, scope);
        } catch (error) { failure = error; tx.abort(); }
      };
      tx.oncomplete = () => { settled(); if (result) resolve(result); else reject(new Error("The build library update did not complete.")); };
      tx.onabort = tx.onerror = () => { settled(); reject(failure ?? new Error("Could not save the build library. Its previous saved version is retained.")); };
    });
  }
}
