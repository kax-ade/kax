import { MAX_COVER_BYTES, MAX_GAMES, type Library } from "@cadre/game-library-plugin/model";
export type LibraryDocument = { library: Library; covers: Record<string, { mime: string; bytes: Uint8Array; projectCoverId?: string | null }> };
export interface LibraryRepository {
  read(scope: string): Promise<LibraryDocument>;
  update(scope: string, revision: number, mutate: (document: LibraryDocument) => void): Promise<LibraryDocument>;
}
export function emptyLibrary(): LibraryDocument { return { library: { revision: 0, games: [] }, covers: {} }; }
export class IndexedLibraryRepository implements LibraryRepository {
  private database?: Promise<IDBDatabase>;
  private db(): Promise<IDBDatabase> {
    return this.database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("cadre.game-library", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("libraries");
      request.onsuccess = () => { const database = request.result; database.onversionchange = () => { database.close(); this.database = undefined; }; resolve(database); };
      request.onerror = request.onblocked = () => { this.database = undefined; reject(new Error("Game library storage is unavailable. Your game files were retained.")); };
    });
  }
  async read(scope: string): Promise<LibraryDocument> {
    const db = await this.db();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("libraries", "readonly"), request = tx.objectStore("libraries").get(scope);
      tx.oncomplete = () => resolve(request.result as LibraryDocument ?? emptyLibrary());
      tx.onabort = tx.onerror = () => reject(new Error("Could not read the game library."));
    });
  }
  async update(scope: string, revision: number, mutate: (document: LibraryDocument) => void): Promise<LibraryDocument> {
    const db = await this.db();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("libraries", "readwrite"), store = tx.objectStore("libraries"), request = store.get(scope);
      let output: LibraryDocument, failure: unknown;
      request.onsuccess = () => {
        try {
          output = request.result as LibraryDocument ?? emptyLibrary();
          if (output.library.revision !== revision) throw new Error("The library changed in another tab. Reload it before editing.");
          mutate(output);
          if (output.library.games.length > MAX_GAMES || Object.values(output.covers).some(cover => cover.bytes.byteLength > MAX_COVER_BYTES)
            || new TextEncoder().encode(JSON.stringify(output.library)).byteLength > 512 * 1024) throw new Error("This library has reached its storage limit.");
          output.library.revision++; store.put(output, scope);
        } catch (error) { failure = error; tx.abort(); }
      };
      tx.oncomplete = () => resolve(output);
      tx.onabort = tx.onerror = () => reject(failure ?? new Error("Could not save the library. Your game files were retained."));
    });
  }
}
