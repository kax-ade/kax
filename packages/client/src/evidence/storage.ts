import { SealedEvidence } from "./image.js";
import {
  documentMetadataBytes, EvidenceDocumentSchema, EvidenceError, evidenceScopeKey, EVIDENCE_LIMITS,
  type EvidenceDocument, type EvidenceScope, type SavedEvidenceDocument,
} from "./schema.js";

interface StoredBlob { bytes: Uint8Array; references: number }
interface StoredDocument extends SavedEvidenceDocument { charge: number }
export interface LoadedEvidence extends SavedEvidenceDocument { evidence: SealedEvidence[] }
const stores = ["documents", "blobs", "stats"];
const docCharge = (document: EvidenceDocument, revision: number) => documentMetadataBytes({ document, revision })
  + new TextEncoder().encode(evidenceScopeKey(document.scope) + document.id).length + 64;
const blobCharge = (scope: string, hash: string, bytes: number) => bytes + new TextEncoder().encode(scope + hash).length + 64;
const checkedRevision = (revision: number) => {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) throw new EvidenceError("invalid", "Invalid evidence revision");
};
function checkedSaved(value: unknown, scope: string): StoredDocument | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new EvidenceError("invalid", "Invalid saved evidence");
  const candidate = value as Partial<StoredDocument>;
  const document = EvidenceDocumentSchema.parse(candidate.document);
  if (evidenceScopeKey(document.scope) !== scope || !Number.isSafeInteger(candidate.revision) || candidate.revision! < 1
    || candidate.charge !== docCharge(document, candidate.revision!)) throw new EvidenceError("invalid", "Invalid saved evidence metadata");
  return { document, revision: candidate.revision!, charge: candidate.charge };
}
function checkedBlob(value: unknown): StoredBlob | undefined {
  if (value === undefined) return undefined;
  const candidate = value as Partial<StoredBlob>;
  if (!candidate || !(candidate.bytes instanceof Uint8Array) || candidate.bytes.byteLength > EVIDENCE_LIMITS.sourceBytes
    || !Number.isSafeInteger(candidate.references) || candidate.references! < 1) throw new EvidenceError("invalid", "Invalid saved evidence pixels");
  return candidate as StoredBlob;
}

/** Host-internal persistence. Callers must separately enforce live authorization before/after awaits. */
export class EvidenceRepository {
  #database: Promise<IDBDatabase> | undefined;
  constructor(private readonly factory: IDBFactory = globalThis.indexedDB, private readonly name = "cadre.spot-evidence", private readonly quota = EVIDENCE_LIMITS.storageBytes) {
    if (!Number.isSafeInteger(quota) || quota < 1 || quota > EVIDENCE_LIMITS.storageBytes) throw new EvidenceError("invalid", "Invalid evidence storage quota");
  }

  private open(): Promise<IDBDatabase> {
    if (!this.factory) return Promise.reject(new EvidenceError("unavailable", "Evidence storage is unavailable"));
    return this.#database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(this.name, 1);
      let blocked = false;
      request.onupgradeneeded = () => {
        request.result.createObjectStore("documents");
        request.result.createObjectStore("blobs");
        request.result.createObjectStore("stats").put(0, "usage");
      };
      request.onerror = () => reject(request.error ?? new EvidenceError("unavailable", "Evidence storage could not open"));
      request.onblocked = () => { blocked = true; reject(new EvidenceError("busy", "Evidence storage upgrade is blocked")); };
      request.onsuccess = () => {
        const database = request.result;
        if (blocked) { database.close(); return; }
        database.onversionchange = () => { database.close(); this.#database = undefined; };
        resolve(database);
      };
    }).catch((error: unknown) => { this.#database = undefined; throw error; });
  }

  async close(): Promise<void> { const db = this.#database; this.#database = undefined; (await db)?.close(); }

  private async transaction<T>(mode: IDBTransactionMode, body: (tx: IDBTransaction, result: (value: T) => void, guard: (fn: () => void) => void) => void): Promise<T> {
    const database = await this.open();
    return new Promise<T>((resolve, reject) => {
      const tx = database.transaction(stores, mode);
      let value: T;
      let assigned = false;
      let failure: unknown;
      const guard = (fn: () => void) => {
        try { fn(); } catch (error) { failure = error; tx.abort(); }
      };
      tx.oncomplete = () => assigned ? resolve(value) : reject(new EvidenceError("invalid", "Evidence transaction produced no result"));
      tx.onabort = () => reject(failure ?? tx.error ?? new EvidenceError("unavailable", "Evidence transaction was interrupted"));
      // Abort is the durable failure boundary; a successful request is not a successful save.
      tx.onerror = () => { failure ??= tx.error; };
      guard(() => body(tx, (next) => { value = next; assigned = true; }, guard));
    });
  }

  async save(input: unknown, pixels: readonly SealedEvidence[], expectedRevision: number): Promise<SavedEvidenceDocument> {
    checkedRevision(expectedRevision);
    const document = EvidenceDocumentSchema.parse(input);
    if (pixels.length !== document.attachments.length) throw new EvidenceError("invalid", "Each attachment requires sealed evidence");
    const available = new Map(pixels.map((item) => [item.receipt.id, item]));
    for (const receipt of document.attachments) {
      const sealed = available.get(receipt.id);
      if (!sealed || JSON.stringify(sealed.receipt) !== JSON.stringify(receipt)) throw new EvidenceError("invalid", "Receipt does not match sealed evidence");
    }
    // Copy before the first await: callers cannot mutate the bytes while IndexedDB is opening.
    const supplied = new Map<string, Uint8Array>();
    for (const receipt of document.attachments) {
      const sealed = available.get(receipt.id);
      if (sealed) supplied.set(receipt.image.sha256, sealed.copyBytes());
    }
    return (await this.mutate(document.scope, document.id, expectedRevision, document, supplied))!;
  }

  async delete(scope: EvidenceScope, id: string, expectedRevision: number): Promise<void> {
    checkedRevision(expectedRevision);
    await this.mutate(scope, id, expectedRevision);
  }

  private async mutate(scopeInput: EvidenceScope, id: string, expectedRevision: number, document?: EvidenceDocument, supplied = new Map<string, Uint8Array>()): Promise<SavedEvidenceDocument | undefined> {
    const scope = evidenceScopeKey(scopeInput);
    if (!id || id.length > 256) throw new EvidenceError("invalid", "Invalid evidence document ID");
    return this.transaction("readwrite", (tx, result, guard) => {
      const documents = tx.objectStore("documents"), blobs = tx.objectStore("blobs"), stats = tx.objectStore("stats");
      const request = documents.get([scope, id]);
      request.onsuccess = () => guard(() => {
        const previous = checkedSaved(request.result, scope);
        if ((previous?.revision ?? 0) !== expectedRevision) throw new EvidenceError("conflict", "Evidence changed since it was opened");
        const oldHashes = new Set(previous?.document.attachments.map((receipt) => receipt.image.sha256));
        const newHashes = new Set(document?.attachments.map((receipt) => receipt.image.sha256));
        const hashes = new Set([...oldHashes, ...newHashes]);
        const loaded = new Map<string, StoredBlob | undefined>();
        let usage: number, sequence: number;
        let pending = hashes.size + 2;
        const ready = () => {
          if (--pending !== 0) return;
          // A fixed-size database sequence survives deletion without accumulating tombstones.
          const revision = Math.max(sequence, expectedRevision) + 1;
          checkedRevision(revision);
          let nextUsage = usage - (previous?.charge ?? 0) + (document ? docCharge(document, revision) : 0);
          for (const hash of hashes) {
            const existing = loaded.get(hash);
            const delta = Number(newHashes.has(hash)) - Number(oldHashes.has(hash));
            const references = (existing?.references ?? 0) + delta;
            if (references < 0 || (oldHashes.has(hash) && !existing)) throw new EvidenceError("invalid", "Saved evidence reference is missing");
            if (references === 0) {
              if (existing) { blobs.delete([scope, hash]); nextUsage -= blobCharge(scope, hash, existing.bytes.byteLength); }
            } else if (!existing) {
              const bytes = supplied.get(hash);
              if (!bytes) throw new EvidenceError("invalid", "New evidence pixels are missing");
              blobs.put({ bytes, references } satisfies StoredBlob, [scope, hash]);
              nextUsage += blobCharge(scope, hash, bytes.byteLength);
            } else {
              const bytes = supplied.get(hash) ?? existing.bytes;
              if (bytes.byteLength !== existing.bytes.byteLength) throw new EvidenceError("invalid", "Saved evidence blob length changed");
              blobs.put({ bytes, references } satisfies StoredBlob, [scope, hash]);
            }
          }
          if (!Number.isSafeInteger(nextUsage) || nextUsage < 0) throw new EvidenceError("invalid", "Invalid evidence quota accounting");
          if (nextUsage > this.quota) throw new EvidenceError("quota", "Saved evidence storage is full");
          stats.put(nextUsage, "usage");
          stats.put(revision, "revision");
          if (document) {
            const saved: StoredDocument = { document, revision, charge: docCharge(document, revision) };
            documents.put(saved, [scope, id]);
            result({ document, revision });
          } else {
            documents.delete([scope, id]);
            result(undefined);
          }
        };
        for (const hash of hashes) {
          const get = blobs.get([scope, hash]);
          get.onsuccess = () => guard(() => { loaded.set(hash, checkedBlob(get.result)); ready(); });
        }
        const getUsage = stats.get("usage");
        getUsage.onsuccess = () => guard(() => {
          usage = getUsage.result as number;
          if (!Number.isSafeInteger(usage) || usage < 0) throw new EvidenceError("invalid", "Invalid evidence usage record");
          ready();
        });
        const getRevision = stats.get("revision");
        getRevision.onsuccess = () => guard(() => {
          sequence = getRevision.result === undefined ? 0 : getRevision.result as number;
          checkedRevision(sequence);
          ready();
        });
      });
    });
  }

  async load(scopeInput: EvidenceScope, id: string): Promise<LoadedEvidence | undefined> {
    const scope = evidenceScopeKey(scopeInput);
    const snapshot = await this.transaction<{ saved: StoredDocument; pixels: Uint8Array[] } | undefined>("readonly", (tx, result, guard) => {
      const get = tx.objectStore("documents").get([scope, id]);
      get.onsuccess = () => guard(() => {
        const saved = checkedSaved(get.result, scope);
        if (!saved) { result(undefined); return; }
        const pixels: Uint8Array[] = [];
        let pending = saved.document.attachments.length;
        saved.document.attachments.forEach((receipt, index) => {
          const request = tx.objectStore("blobs").get([scope, receipt.image.sha256]);
          request.onsuccess = () => guard(() => {
            const blob = checkedBlob(request.result);
            if (!blob) throw new EvidenceError("invalid", "Saved evidence pixels are missing");
            pixels[index] = blob.bytes;
            if (--pending === 0) result({ saved, pixels });
          });
        });
      });
    });
    if (!snapshot) return undefined;
    const evidence = await Promise.all(snapshot.saved.document.attachments.map((receipt, index) => SealedEvidence.restore(receipt, snapshot.pixels[index])));
    return { document: snapshot.saved.document, revision: snapshot.saved.revision, evidence };
  }

  async list(scopeInput: EvidenceScope): Promise<SavedEvidenceDocument[]> {
    const scope = evidenceScopeKey(scopeInput);
    return this.transaction("readonly", (tx, result, guard) => {
      const found: SavedEvidenceDocument[] = [];
      // Every string key sorts below an array key; this includes IDs beginning with U+FFFF.
      const request = tx.objectStore("documents").openCursor(IDBKeyRange.bound([scope], [scope, []], false, true));
      request.onsuccess = () => guard(() => {
        const cursor = request.result;
        if (!cursor) { result(found); return; }
        const saved = checkedSaved(cursor.value, scope)!;
        found.push({ document: saved.document, revision: saved.revision }); cursor.continue();
      });
    });
  }
}
