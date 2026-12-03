// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EvidenceRepository } from "./storage.js";
import { evidenceScopeKey } from "./schema.js";
import { document, scope, seal } from "./test-support.js";

const repositories: EvidenceRepository[] = [];
function repository(factory = new IDBFactory(), name = "evidence", quota?: number) {
  const repo = new EvidenceRepository(factory, name, quota); repositories.push(repo); return repo;
}
async function records(factory: IDBFactory, store: string): Promise<any[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open("evidence"); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store), get = tx.objectStore(store).getAll();
    tx.oncomplete = () => { db.close(); resolve(get.result); }; tx.onabort = () => { db.close(); reject(tx.error); };
  });
}
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(repositories.splice(0).map((repo) => repo.close())); });

describe("atomic evidence repository", () => {
  it("retains a sampled comment and its sheet as separate hashed attachments after reopening", async () => {
    const factory = new IDBFactory(), repo = repository(factory);
    const frame = await seal({ id: "sample-a", representation: "history-thumbnail", originalSha256: "b".repeat(64) });
    const sheet = await seal({ id: "sheet-a", representation: "film-sheet", originalSha256: frame.receipt.image.sha256,
      film: { basis: "host-elapsed", pickedId: frame.receipt.id, frames: [{ id: frame.receipt.id, sha256: frame.receipt.image.sha256, timeMs: frame.receipt.elapsedMs, offsetMs: 0 }] } });
    await repo.save(document(frame, { attachments: [frame.receipt, sheet.receipt] }), [frame, sheet], 0); await repo.close();
    const recovered = await repository(factory).load(scope, "document-a");
    expect(recovered?.evidence.map(item => item.receipt.representation)).toEqual(["history-thumbnail", "film-sheet"]);
    expect(recovered?.evidence[1].receipt.film).toEqual(sheet.receipt.film);
    expect(recovered?.evidence[1].copyBytes()).toEqual(sheet.copyBytes());
  });
  it("commits exact evidence and reopens it after closing the repository", async () => {
    const factory = new IDBFactory(), repo = repository(factory), evidence = await seal(), value = document(evidence);
    const saved = await repo.save(value, [evidence], 0);
    expect(saved.revision).toBe(1);
    value.text = "caller mutation";
    await repo.close();
    const reopened = await repository(factory).load(scope, "document-a");
    expect(reopened?.document.text).toBe("Please fix this spot");
    expect(reopened?.evidence[0].copyBytes()).toEqual(evidence.copyBytes());
    expect(await repo.list({ ...scope, machineIdentity: "pin-b" })).toEqual([]);
    expect(await repo.load({ ...scope, viewerId: "viewer-b" }, "document-a")).toBeUndefined();
  });

  it("deduplicates bytes within a scope and releases only the last document reference", async () => {
    const factory = new IDBFactory(), repo = repository(factory), evidence = await seal();
    await repo.save(document(evidence), [evidence], 0);
    const second = await seal({ id: "capture-b" });
    const savedSecond = await repo.save(document(second, { id: "document-b" }), [second], 0);
    expect((await records(factory, "blobs")).map((blob) => blob.references)).toEqual([2]);
    await repo.delete(scope, "document-a", 1);
    expect((await records(factory, "blobs")).map((blob) => blob.references)).toEqual([1]);
    expect((await repo.load(scope, "document-b"))?.evidence[0].receipt.id).toBe("capture-b");
    await repo.delete(scope, "document-b", savedSecond.revision);
    expect(await records(factory, "blobs")).toEqual([]);
    expect(await records(factory, "stats")).toEqual([4, 0]);
  });

  it("lists every accepted string ID without crossing into another identity scope", async () => {
    const repo = repository(), evidence = await seal();
    await repo.save(document(evidence, { id: "\uffff-tail" }), [evidence], 0);
    const other = await seal({ scope: { ...scope, machineIdentity: "other" } });
    await repo.save(document(other), [other], 0);
    expect((await repo.list(scope)).map((saved) => saved.document.id)).toEqual(["\uffff-tail"]);
  });

  it("serializes independent writers and rejects a stale CAS without overwriting", async () => {
    const factory = new IDBFactory(), first = repository(factory), second = repository(factory), evidence = await seal();
    await first.save(document(evidence), [evidence], 0);
    const results = await Promise.allSettled([
      first.save(document(evidence, { text: "writer one" }), [evidence], 1),
      second.save(document(evidence, { text: "writer two" }), [evidence], 1),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason.code).toBe("conflict");
    expect((await first.load(scope, "document-a"))?.revision).toBe(2);
    await expect(first.delete(scope, "document-a", 1)).rejects.toMatchObject({ code: "conflict" });
  });

  it("rolls quota failures back across documents, blobs, references and accounting", async () => {
    const factory = new IDBFactory(), repo = repository(factory, "evidence", 2500), evidence = await seal();
    await repo.save(document(evidence), [evidence], 0);
    const before = await records(factory, "stats");
    await expect(repo.save(document(evidence, { text: "x".repeat(2400) }), [evidence], 1)).rejects.toMatchObject({ code: "quota" });
    expect((await repo.load(scope, "document-a"))?.document.text).toBe("Please fix this spot");
    expect(await records(factory, "stats")).toEqual(before);
    expect((await records(factory, "blobs"))[0].references).toBe(1);
    const other = await seal({ id: "other", scope: { ...scope, viewerId: "other" } });
    await expect(repo.save(document(other, { id: "other", text: "x".repeat(2000) }), [other], 0)).rejects.toMatchObject({ code: "quota" });
    expect(await repo.list(other.receipt.scope)).toEqual([]);
    expect(await records(factory, "blobs")).toHaveLength(1);
  });

  it("does not report Saved when a put succeeds but the transaction later aborts", async () => {
    const factory = new IDBFactory(), repo = repository(factory), evidence = await seal();
    await repo.list(scope); // Finish schema creation before intercepting ordinary writes.
    const original = IDBObjectStore.prototype.put;
    let aborted = false;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
      const request = original.apply(this, args);
      if (this.name === "documents" && !aborted) request.addEventListener("success", () => { aborted = true; this.transaction.abort(); });
      return request;
    });
    await expect(repo.save(document(evidence), [evidence], 0)).rejects.toThrow();
    expect(aborted).toBe(true);
    expect(await repo.list(scope)).toEqual([]);
    expect(await records(factory, "blobs")).toEqual([]);
    expect(await records(factory, "stats")).toEqual([0]);
  });

  it("rejects forged receipt metadata, missing pixels and persisted byte corruption", async () => {
    const factory = new IDBFactory(), repo = repository(factory), evidence = await seal();
    await expect(repo.save(document(evidence), [], 0)).rejects.toThrow("sealed evidence");
    await expect(repo.save(document(evidence, { attachments: [{ ...evidence.receipt, capturedAt: 123 }] }), [evidence], 0)).rejects.toThrow("does not match");
    await repo.save(document(evidence), [evidence], 0);
    const db = await new Promise<IDBDatabase>((resolve) => { const request = factory.open("evidence"); request.onsuccess = () => resolve(request.result); });
    await new Promise<void>((resolve) => {
      const tx = db.transaction("blobs", "readwrite"), store = tx.objectStore("blobs");
      const key = [evidenceScopeKey(scope), evidence.receipt.image.sha256], get = store.get(key);
      get.onsuccess = () => { const blob = get.result; blob.bytes[40] ^= 1; store.put(blob, key); };
      tx.oncomplete = () => { db.close(); resolve(); };
    });
    await expect(repo.load(scope, "document-a")).rejects.toThrow("integrity");
  });
});
