// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { EvidenceController, type EvidenceAccess } from "./controller.js";
import { deferred, document, scope, seal } from "./test-support.js";
import type { LoadedEvidence } from "./storage.js";

function setup() {
  let access: EvidenceAccess | undefined = { scope, generation: "frame-a" };
  const repo = { save: vi.fn(), load: vi.fn(), list: vi.fn(), delete: vi.fn() };
  const controller = new EvidenceController(repo, () => access);
  return { repo, controller, change: (next: EvidenceAccess | undefined) => { access = next; } };
}

describe("evidence draft lifecycle", () => {
  it("refuses to reopen a document while its deletion is in progress", async () => {
    const { repo, controller } = setup(), evidence = await seal(), value = document(evidence), removed = deferred<void>();
    repo.delete.mockReturnValueOnce(removed.promise); repo.load.mockResolvedValue({ document: value, revision: 1, evidence: [evidence] });
    const deleting = controller.delete(value.id, 1);
    await expect(controller.reopen(value.id, async () => true)).rejects.toMatchObject({ code: "busy" });
    removed.resolve(); await deleting; expect(controller.draft).toBeUndefined();
  });
  it("refuses a recovery snapshot deleted during review", async () => {
    const { repo, controller } = setup(), evidence = await seal(), value = document(evidence), review = deferred<boolean>(), entered = deferred<void>();
    repo.load.mockResolvedValueOnce({ document: value, revision: 1, evidence: [evidence] });
    const reopening = controller.reopen(value.id, () => { entered.resolve(); return review.promise; }); await entered.promise;
    await controller.delete(value.id, 1); review.resolve(true);
    await expect(reopening).rejects.toMatchObject({ code: "conflict" }); expect(controller.draft).toBeUndefined();
  });
  it("refuses edits while the saved draft is being deleted", async () => {
    const { repo, controller } = setup(), evidence = await seal(), value = document(evidence);
    controller.begin(value, [evidence]); repo.save.mockResolvedValueOnce({ document: value, revision: 1 }); await controller.save();
    const removed = deferred<void>(); repo.delete.mockReturnValueOnce(removed.promise);
    const deleting = controller.delete(value.id, 1);
    expect(() => controller.edit("newer text", undefined, 102)).toThrow(/delet/i);
    await expect(controller.save()).rejects.toMatchObject({ code: "busy" });
    removed.resolve(); await deleting; expect(controller.draft).toBeUndefined();
  });
  it("keeps edits unsaved until durable commit, and preserves them on storage failure", async () => {
    const { repo, controller } = setup(), evidence = await seal(), value = document(evidence);
    controller.begin(value, [evidence]);
    const committed = deferred<{ document: typeof value; revision: number }>(); repo.save.mockReturnValueOnce(committed.promise);
    const pending = controller.save();
    expect(controller.draft?.saved).toBe(false);
    committed.resolve({ document: value, revision: 1 });
    await expect(pending).resolves.toBe("saved");
    controller.edit("new annotation", { kind: "point", x: 0.1, y: 0.9 }, 101);
    repo.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(controller.save()).rejects.toThrow("disk full");
    expect(controller.draft).toMatchObject({ saved: false, revision: 1, document: { text: "new annotation" } });
  });

  it("does not mark newer edits Saved when an older version commits", async () => {
    const { repo, controller } = setup(), evidence = await seal(), value = document(evidence);
    controller.begin(value, [evidence]);
    const committed = deferred<{ document: typeof value; revision: number }>(); repo.save.mockReturnValueOnce(committed.promise);
    const pending = controller.save();
    controller.edit("typed while saving", undefined, 101);
    await expect(controller.save()).rejects.toMatchObject({ code: "busy" });
    committed.resolve({ document: value, revision: 1 });
    await expect(pending).resolves.toBe("edited");
    expect(controller.draft).toMatchObject({ saved: false, revision: 1, document: { text: "typed while saving" } });
    repo.save.mockResolvedValueOnce({ document: controller.draft!.document, revision: 2 });
    await controller.save();
    expect(repo.save.mock.calls[1][2]).toBe(1);
    expect(controller.draft?.saved).toBe(true);
  });

  it("does not silently replace unsaved work or overwrite edits during reopen", async () => {
    const { repo, controller } = setup(), evidence = await seal(), value = document(evidence);
    controller.begin(value, [evidence]);
    expect(() => controller.begin({ ...value, id: "other" }, [evidence])).toThrow("Save or discard");
    await expect(controller.reopen("other", async () => true)).rejects.toThrow("Save or discard");
    controller.discard();
    const read = deferred<LoadedEvidence>(); repo.load.mockReturnValueOnce(read.promise);
    const pending = controller.reopen("document-a", async () => true);
    controller.begin({ ...value, id: "new-draft" }, [evidence]);
    read.resolve({ document: value, revision: 1, evidence: [evidence] });
    await expect(pending).rejects.toMatchObject({ code: "conflict" });
    expect(controller.draft?.document.id).toBe("new-draft");
  });

  it("does not adopt an old save into a replacement draft that reused the same ID", async () => {
    const { repo, controller } = setup(), evidence = await seal(), value = document(evidence);
    controller.begin(value, [evidence]);
    const commit = deferred<{ document: typeof value; revision: number }>(); repo.save.mockReturnValueOnce(commit.promise);
    const saving = controller.save();
    controller.discard(); controller.begin({ ...value, text: "replacement" }, [evidence]);
    commit.resolve({ document: value, revision: 1 });
    await expect(saving).resolves.toBe("edited");
    expect(controller.draft).toMatchObject({ revision: 0, saved: false, document: { text: "replacement" } });
  });

  it.each(["identity", "generation", "revocation"])("discards a late read after %s changes", async (kind) => {
    const { repo, controller, change } = setup(), evidence = await seal(), value = document(evidence);
    const read = deferred<LoadedEvidence>(); repo.load.mockReturnValueOnce(read.promise);
    const pending = controller.reopen(value.id, async () => true);
    change(kind === "revocation" ? undefined : { scope: kind === "identity" ? { ...scope, machineIdentity: "other" } : scope, generation: kind === "generation" ? "new-frame" : "frame-a" });
    read.resolve({ document: value, revision: 1, evidence: [evidence] });
    await expect(pending).rejects.toMatchObject({ code: "revoked" });
    if (kind === "revocation") expect(() => controller.draft).toThrow("unavailable");
    else expect(controller.draft).toBeUndefined();
  });

  it("hides in-memory pixels immediately when authorization is lost", async () => {
    const { controller, change } = setup(), evidence = await seal();
    controller.begin(document(evidence), [evidence]);
    change(undefined);
    expect(() => controller.draft).toThrow("unavailable");
    change({ scope, generation: "frame-a" });
    expect(controller.draft).toBeUndefined();
  });

  it("requires historical recovery review and rechecks authorization after it", async () => {
    const { repo, controller, change } = setup(), evidence = await seal({ frameGeneration: "historical" }), value = document(evidence);
    expect(() => controller.begin(value, [evidence])).toThrow("recovery review");
    repo.load.mockResolvedValue({ document: value, revision: 1, evidence: [evidence] });
    const declined = vi.fn(async () => false);
    await expect(controller.reopen(value.id, declined)).resolves.toBe(false);
    expect(declined).toHaveBeenCalledOnce(); expect(controller.draft).toBeUndefined();
    const confirmation = deferred<boolean>();
    const reviewing = deferred<void>();
    const pending = controller.reopen(value.id, async () => { reviewing.resolve(); return confirmation.promise; });
    await reviewing.promise;
    change({ scope: { ...scope, machineIdentity: "another-machine" }, generation: "frame-a" });
    confirmation.resolve(true);
    await expect(pending).rejects.toMatchObject({ code: "revoked" });
    expect(controller.draft).toBeUndefined();
  });
});
