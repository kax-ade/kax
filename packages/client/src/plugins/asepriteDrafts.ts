/** Private editor drafts live in the host's IndexedDB; opaque plugin frames cannot reach it. */
export interface AsepriteDraft { name: string; bytes: Uint8Array }
import { pluginScopeKey, type PluginScope } from "../workbench/pluginContext.js";
type DraftIdentity = PluginScope & { machineId: string };

// A complete accepted edit survives a frame reload even when IndexedDB cannot commit it. This is
// recovery for the current app lifetime, not a durable-save acknowledgement.
const recovery = new Map<string, AsepriteDraft>();
const draftKey = (identity: DraftIdentity) => identity.contextId === undefined
  ? [identity.machineId, identity.sessionId!] : ["scope", pluginScopeKey(identity)];
const key = (identity: DraftIdentity) => JSON.stringify(draftKey(identity));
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
async function transaction(identity: DraftIdentity, draft?: AsepriteDraft, migrate = false, preserveLegacy = false): Promise<AsepriteDraft | undefined> {
  const db = await open();
  return await new Promise((resolve, reject) => {
    // Claim an old session draft once, atomically. Leaving it at the legacy key would let
    // every later connection with the same machine/session identifiers adopt the same pixels.
    const tx = db.transaction("drafts", draft || migrate ? "readwrite" : "readonly");
    const store = tx.objectStore("drafts");
    const key = draftKey(identity);
    let request = draft ? store.put(draft, key) : store.get(key);
    if (migrate) {
      request.onsuccess = () => {
        if (request.result !== undefined) return;
        const legacyKey = [identity.machineId, identity.sessionId!];
        request = store.get(legacyKey);
        request.onsuccess = () => {
          if (request.result === undefined) return;
          store.put(request.result, key);
          if (!preserveLegacy) store.delete(legacyKey);
        };
      };
    }
    tx.oncomplete = () => resolve(draft ?? request.result as AsepriteDraft | undefined);
    tx.onabort = () => reject(tx.error ?? new Error("Pixel Studio draft storage was interrupted."));
    tx.onerror = () => reject(tx.error ?? request.error);
  });
}

export async function readAsepriteDraft(identity: DraftIdentity, confirmLegacy?: () => Promise<boolean>, preserveLegacy = false): Promise<AsepriteDraft | undefined> {
  const draft = await transaction(identity);
  if (draft || identity.contextId === undefined || identity.sessionId === undefined || !confirmLegacy) return draft;
  // Old records carry no connection provenance. Never expose one to a scoped frame without
  // the user's explicit choice to recover it into this connection.
  const legacy = await transaction({ machineId: identity.machineId, sessionId: identity.sessionId });
  if (!legacy || !(await confirmLegacy())) return undefined;
  return transaction(identity, undefined, true, preserveLegacy);
}
export async function writeAsepriteDraft(identity: DraftIdentity, draft: AsepriteDraft): Promise<void> {
  await transaction(identity, draft);
}
