/** Private editor drafts live in the host's IndexedDB; opaque plugin frames cannot reach it. */
export interface AsepriteDraft { name: string; bytes: Uint8Array }
type DraftIdentity = { machineId: string; sessionId: string };

// A complete accepted edit survives a frame reload even when IndexedDB cannot commit it. This is
// recovery for the current app lifetime, not a durable-save acknowledgement.
const recovery = new Map<string, AsepriteDraft>();
const key = (identity: DraftIdentity) => JSON.stringify([identity.machineId, identity.sessionId]);
export const recoveredAsepriteDraft = (identity: DraftIdentity): AsepriteDraft | undefined => recovery.get(key(identity));
export const retainAsepriteDraft = (identity: DraftIdentity, draft: AsepriteDraft): void => { recovery.set(key(identity), draft); };
export function forgetAsepriteDraft(identity: DraftIdentity, expected?: AsepriteDraft): void {
  if (!expected || recovery.get(key(identity)) === expected) recovery.delete(key(identity));
}

let database: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("cadre.aseprite", 1);
      let blocked = false;
      request.onupgradeneeded = () => request.result.createObjectStore("drafts");
      request.onerror = () => reject(request.error);
      request.onblocked = () => { blocked = true; reject(new Error("Pixel Studio draft storage is busy.")); };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
    }).catch((error: unknown) => { database = undefined; throw error; });
  }
  return database;
}

/** Resolve only when the transaction commits: a successful put request can still hit quota. */
async function transaction(identity: DraftIdentity, draft?: AsepriteDraft): Promise<AsepriteDraft | undefined> {
  const db = await open();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction("drafts", draft ? "readwrite" : "readonly");
    const store = tx.objectStore("drafts");
    const key = [identity.machineId, identity.sessionId];
    const request = draft ? store.put(draft, key) : store.get(key);
    tx.oncomplete = () => resolve(draft ?? request.result as AsepriteDraft | undefined);
    tx.onabort = () => reject(tx.error ?? new Error("Pixel Studio draft storage was interrupted."));
    tx.onerror = () => reject(tx.error ?? request.error);
  });
}

export const readAsepriteDraft = (identity: DraftIdentity): Promise<AsepriteDraft | undefined> => transaction(identity);
export async function writeAsepriteDraft(identity: DraftIdentity, draft: AsepriteDraft): Promise<void> {
  await transaction(identity, draft);
}
