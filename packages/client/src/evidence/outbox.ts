import { EvidenceError, evidenceScopeKey, type EvidenceScope, type EvidenceReceipt } from "./schema.js";

export interface EvidenceDeliveryImage { receipt: EvidenceReceipt; bytes: Uint8Array; fileName: string }
export interface EvidenceDelivery {
  id: string; scope: EvidenceScope; sessionId: string; text: string; images: EvidenceDeliveryImage[];
  status: "pending" | "inserted" | "closed";
  createdAt: number;
  composer?: EvidenceComposerRecord;
}
export interface EvidenceComposerAttachment { id: string; file?: File; [field: string]: unknown }
export interface EvidenceComposerRecord { operationId: string; text: string; version: number; attachments: readonly EvidenceComposerAttachment[] }
const MAX_ROWS = 16, MAX_BYTES = 32 * 1024 * 1024;
const snapshotCharge = (record: EvidenceComposerRecord | undefined) => record ? new TextEncoder().encode(JSON.stringify(record)).length
  + record.attachments.reduce((n, a) => n + (a.file?.size ?? 0), 0) + 256 : 0;
const validateSnapshot = (record: EvidenceComposerRecord) => {
  if (record.text.length > 160_000 || record.attachments.length > 4 || record.attachments.some(a => a.file && a.file.size > 4 * 1024 * 1024)) throw new EvidenceError("quota", "Evidence composer is too large to retain");
  let nodes = 0;
  const json = (value: unknown, depth: number): void => {
    if (++nodes > 10_000 || depth > 32) throw new EvidenceError("quota", "Evidence attachment metadata is too large");
    if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return;
    if (typeof value !== "object" || !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new EvidenceError("invalid", "Evidence attachment metadata must be JSON; binary data belongs in file");
    }
    for (const child of Object.values(value)) json(child, depth + 1);
  };
  for (const attachment of record.attachments) {
    if (attachment.file !== undefined && !(attachment.file instanceof Blob)) throw new EvidenceError("invalid", "Invalid evidence attachment file");
    const { file: _file, ...metadata } = attachment;
    json(metadata, 0);
  }
};
// Count both the retained operation snapshot and its independently stored composer marker.
const charge = (row: EvidenceDelivery) => new TextEncoder().encode(JSON.stringify({ ...row, images: row.images.map(image => ({ ...image, bytes: undefined })) })).length
  + row.images.reduce((total, image) => total + image.bytes.byteLength, 0) + snapshotCharge(row.composer) * 2 + 256;
const targetKey = (scope: EvidenceScope, sessionId: string) => JSON.stringify([evidenceScopeKey(scope), sessionId]);

/** Durable intent and composer marker. No operation is automatically reinserted after a crash. */
export class EvidenceOutbox {
  #database?: Promise<IDBDatabase>;
  constructor(private readonly factory: IDBFactory = globalThis.indexedDB, private readonly name = "cadre.evidence-outbox.v1") {}
  private open(): Promise<IDBDatabase> {
    if (!this.factory) return Promise.reject(new EvidenceError("unavailable", "Evidence draft storage is unavailable"));
    return this.#database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(this.name, 1);
      let cancelled = false;
      request.onupgradeneeded = () => { request.result.createObjectStore("operations"); request.result.createObjectStore("composers"); };
      request.onerror = () => reject(request.error ?? new EvidenceError("unavailable", "Evidence draft storage could not open"));
      request.onblocked = () => { cancelled = true; reject(new EvidenceError("busy", "Evidence draft storage is blocked")); };
      request.onsuccess = () => { if (cancelled) { request.result.close(); return; } const db = request.result; db.onversionchange = () => { db.close(); this.#database = undefined; }; resolve(db); };
    }).catch(error => { this.#database = undefined; throw error; });
  }
  private async write<T>(body: (tx: IDBTransaction, done: (value: T) => void, guard: (action: () => void) => void) => void): Promise<T> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(["operations", "composers"], "readwrite");
      let result: T, assigned = false, failure: unknown;
      const guard = (action: () => void) => { try { action(); } catch (error) { failure = error; tx.abort(); } };
      tx.oncomplete = () => assigned ? resolve(result) : reject(new EvidenceError("invalid", "Draft transaction produced no result"));
      tx.onabort = () => reject(failure ?? tx.error ?? new EvidenceError("unavailable", "Draft storage commit failed"));
      guard(() => body(tx, value => { result = value; assigned = true; }, guard));
    });
  }
  async intent(delivery: EvidenceDelivery): Promise<void> {
    const row = structuredClone(delivery);
    if (row.status !== "pending" || row.composer !== undefined || !row.id || row.id.length > 256 || !row.sessionId || row.images.length > 4 || row.text.length > 160_000
      || row.images.some(image => image.bytes.length > 4 * 1024 * 1024 || evidenceScopeKey(image.receipt.scope) !== evidenceScopeKey(row.scope))) throw new EvidenceError("invalid", "Invalid evidence delivery");
    await this.write<void>((tx, done, guard) => {
      const store = tx.objectStore("operations"), request = store.getAll();
      request.onsuccess = () => guard(() => {
        const rows = request.result as EvidenceDelivery[];
        if (rows.some(prior => prior.id === row.id)) throw new EvidenceError("conflict", "This evidence operation already exists");
        if (rows.length >= MAX_ROWS || rows.reduce((n, prior) => n + charge(prior), charge(row)) > MAX_BYTES) throw new EvidenceError("quota", "Evidence outbox is full; inspect and discard older entries first");
        store.add(row, row.id); done();
      });
    });
  }
  async insert(scope: EvidenceScope, sessionId: string, operationId: string, text: string, version: number): Promise<void> {
    await this.write<void>((tx, done, guard) => {
      const operations = tx.objectStore("operations"), composers = tx.objectStore("composers");
      const request = operations.get(operationId);
      request.onsuccess = () => guard(() => {
        const row = request.result as EvidenceDelivery | undefined;
        if (!row || evidenceScopeKey(row.scope) !== evidenceScopeKey(scope) || row.sessionId !== sessionId || row.status !== "pending" || row.text !== text) throw new EvidenceError("conflict", "Evidence intent changed or was already inserted");
        const existing = composers.get(targetKey(scope, sessionId));
        existing.onsuccess = () => guard(() => {
          if (existing.result !== undefined) throw new EvidenceError("conflict", "This chat has a retained evidence draft to inspect");
          const record: EvidenceComposerRecord = { operationId, text, version, attachments: [] };
          const updated: EvidenceDelivery = { ...row, status: "inserted", composer: record };
          const all = operations.getAll();
          all.onsuccess = () => guard(() => {
            if ((all.result as EvidenceDelivery[]).reduce((n, prior) => n + charge(prior.id === operationId ? updated : prior), 0) > MAX_BYTES) throw new EvidenceError("quota", "Evidence outbox is full");
            operations.put(updated, operationId); composers.put(record, targetKey(scope, sessionId)); done();
          });
        });
      });
    });
  }
  async update(scope: EvidenceScope, sessionId: string, record: EvidenceComposerRecord): Promise<void> {
    const next = structuredClone(record); validateSnapshot(next);
    await this.write<void>((tx, done, guard) => {
      const store = tx.objectStore("composers"), operations = tx.objectStore("operations"), key = targetKey(scope, sessionId), request = store.get(key);
      request.onsuccess = () => guard(() => {
        const marker = request.result as EvidenceComposerRecord | undefined;
        if (!marker || marker.operationId !== next.operationId || marker.version >= next.version) throw new EvidenceError("conflict", "Evidence composer marker changed");
        const all = operations.getAll();
        all.onsuccess = () => guard(() => {
          const rows = all.result as EvidenceDelivery[], operation = rows.find(row => row.id === next.operationId);
          if (!operation || operation.status !== "inserted" || operation.sessionId !== sessionId || evidenceScopeKey(operation.scope) !== evidenceScopeKey(scope)) throw new EvidenceError("revoked", "Evidence operation changed");
          const updated = { ...operation, composer: next };
          if (rows.reduce((n, row) => n + charge(row.id === operation.id ? updated : row), 0) > MAX_BYTES) throw new EvidenceError("quota", "Evidence outbox is full; this edit has not been retained");
          operations.put(updated, operation.id); store.put(next, key); done();
        });
      });
    });
  }
  async close(scope: EvidenceScope, sessionId: string, operationId: string, expectedText?: string): Promise<void> {
    await this.write<void>((tx, done, guard) => {
      const operations = tx.objectStore("operations"), composers = tx.objectStore("composers"), request = operations.get(operationId);
      request.onsuccess = () => guard(() => {
        const row = request.result as EvidenceDelivery | undefined;
        if (!row || row.sessionId !== sessionId || evidenceScopeKey(row.scope) !== evidenceScopeKey(scope)) throw new EvidenceError("revoked", "Evidence operation belongs to another destination");
        operations.put({ ...row, status: "closed" }, operationId);
        const key = targetKey(scope, sessionId), marker = composers.get(key);
        marker.onsuccess = () => guard(() => {
          const saved = marker.result as EvidenceComposerRecord | undefined;
          if (expectedText !== undefined && (saved?.operationId !== operationId || saved.text !== expectedText)) throw new EvidenceError("conflict", "The outgoing evidence draft was not durably retained");
          if (saved?.operationId === operationId) composers.delete(key); done();
        });
      });
    });
  }
  async list(scope: EvidenceScope): Promise<EvidenceDelivery[]> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const tx = database.transaction("operations", "readonly"), request = tx.objectStore("operations").getAll();
      tx.oncomplete = () => resolve((request.result as EvidenceDelivery[]).filter(row => evidenceScopeKey(row.scope) === evidenceScopeKey(scope)));
      tx.onabort = () => reject(tx.error ?? new EvidenceError("unavailable", "Evidence outbox read failed"));
    });
  }
  async discard(scope: EvidenceScope, id: string): Promise<void> {
    await this.write<void>((tx, done, guard) => {
      const operations = tx.objectStore("operations"), composers = tx.objectStore("composers"), request = operations.get(id);
      request.onsuccess = () => guard(() => {
        const row = request.result as EvidenceDelivery | undefined;
        if (!row || evidenceScopeKey(row.scope) !== evidenceScopeKey(scope)) throw new EvidenceError("revoked", "Evidence operation is unavailable");
        const key = targetKey(scope, row.sessionId), marker = composers.get(key);
        marker.onsuccess = () => guard(() => {
          if ((marker.result as EvidenceComposerRecord | undefined)?.operationId === id) composers.delete(key);
          operations.delete(id); done();
        });
      });
    });
  }
}
