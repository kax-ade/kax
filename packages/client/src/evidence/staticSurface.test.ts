// @vitest-environment node
import { describe, expect, it } from "vitest";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { StaticEvidenceSurface } from "./staticSurface.js";
import { EvidenceRepository } from "./storage.js";
import { decoder, deferred, png, scope } from "./test-support.js";
function setup() {
  let allowed = true, generation = "image-frame";
  const repository = new EvidenceRepository(new IDBFactory(), crypto.randomUUID());
  const surface = new StaticEvidenceSurface({ pluginId: "cadre.image-viewer", contributionId: "image", repository,
    access: () => allowed ? { scope, generation } : undefined, reviewRecovery: async () => true, decode: decoder,
    read: async () => ({ bytes: png(), source: { kind: "image", path: "assets/a.png", revision: "original-hash" } }),
  });
  return { surface, repository, revoke: () => { allowed = false; }, replace: () => { generation = "new-frame"; } };
}
describe("image and model evidence surfaces", () => {
  it("keeps image path/revision distinct from a model association and saves a real comparison", async () => {
    const s = setup(), image = await s.surface.capture();
    const model = await s.surface.capturePayload({ bytes: png(), source: { kind: "model-view", association: "viewer-supplied-unverified", resources: [{ path: "model.glb", sha256: "a".repeat(64) }], settings: "Orbit view; camera parameters unavailable" } });
    expect(image.receipt.source).toMatchObject({ kind: "image", path: "assets/a.png" });
    expect(model.receipt.source).toMatchObject({ kind: "model-view", association: "viewer-supplied-unverified" });
    expect(image.receipt.id).not.toBe(model.receipt.id);
    await s.surface.begin("comparison", [image.receipt.id, model.receipt.id], "Before and after"); await s.surface.controller.save();
    const saved = (await s.repository.list(scope))[0]; expect(saved.document.attachments.map(r => r.source.kind)).toEqual(["image", "model-view"]);
    await s.repository.close();
  });
  it("rejects a changed model binding across decode without admitting stale pixels", async () => {
    const s = setup(); let live = true;
    const blocked = deferred<{ width: number; height: number }>();
    const other = new StaticEvidenceSurface({ pluginId: "model", contributionId: "viewer", repository: s.repository,
      access: () => ({ scope, generation: "model-frame" }), reviewRecovery: async () => true,
      read: async () => { throw new Error("unused"); }, decode: async () => blocked.promise });
    const capturing = other.capturePayload({ bytes: png(), source: { kind: "model-view", association: "viewer-supplied-unverified", resources: [{ path: "model.glb", sha256: "a".repeat(64) }], settings: "view" } }, () => live);
    live = false; blocked.resolve({ width: 1, height: 1 }); await expect(capturing).rejects.toThrow(/changed/);
    await s.repository.close();
  });
  it("clears unsaved pixels on authority loss and requires reviewed historical reopen", async () => {
    const s = setup(), image = await s.surface.capture(); await s.surface.begin("comment", [image.receipt.id], "retained");
    await s.surface.controller.save(); const id = s.surface.controller.draft!.document.id;
    s.replace(); expect(s.surface.controller.draft).toBeUndefined(); expect(await s.surface.reopen(id)).toBe(true);
    s.revoke(); s.surface.clear(); expect(() => s.surface.controller.draft).toThrow(/unavailable/); await s.repository.close();
  });
});
