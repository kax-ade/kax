// @vitest-environment node
import { describe, expect, it } from "vitest";
import { EvidenceDocumentSchema, EvidenceMarkSchema, EvidenceReceiptSchema, evidenceScopeKey } from "./schema.js";
import { document, scope, seal } from "./test-support.js";

describe("evidence admission", () => {
  it("rejects sheet provenance that contradicts its selected image hash or clock", async () => {
    const frame = await seal({ representation: "history-thumbnail", originalSha256: "b".repeat(64) });
    const sheet = await seal({ id: "sheet-a", representation: "film-sheet", originalSha256: frame.receipt.image.sha256,
      film: { basis: "host-elapsed", pickedId: frame.receipt.id, frames: [{ id: frame.receipt.id, sha256: frame.receipt.image.sha256, timeMs: frame.receipt.elapsedMs, offsetMs: 0 }] } });
    expect(() => EvidenceReceiptSchema.parse({ ...sheet.receipt, originalSha256: "f".repeat(64) })).toThrow("selected hash");
    expect(() => EvidenceReceiptSchema.parse({ ...sheet.receipt, elapsedMs: 500 })).toThrow("selected hash");
    expect(() => EvidenceDocumentSchema.parse(document(frame, { attachments: [frame.receipt, sheet.receipt] }))).not.toThrow();
    expect(() => EvidenceDocumentSchema.parse(document(frame, { attachments: [{ ...frame.receipt, elapsedMs: 500 }, sheet.receipt] }))).toThrow("selected comment frame");
  });
  it("separates stable identity/workspace keys without delimiter aliases", () => {
    expect(evidenceScopeKey({ ...scope, viewerId: "a:b", machineIdentity: "c" })).not.toBe(evidenceScopeKey({ ...scope, viewerId: "a", machineIdentity: "b:c" }));
    expect(() => evidenceScopeKey({ ...scope, socketId: "socket" } as any)).toThrow();
  });

  it("rejects foreign receipts, excess text, oversized quoted bytes and duplicate attachments", async () => {
    const evidence = await seal();
    const value = document(evidence);
    expect(() => EvidenceDocumentSchema.parse({ ...value, scope: { ...scope, machineIdentity: "pin-b" } })).toThrow();
    expect(() => EvidenceDocumentSchema.parse({ ...value, text: "x".repeat(8193) })).toThrow();
    expect(() => EvidenceDocumentSchema.parse({ ...value, quotedObservation: "界".repeat(6000) })).toThrow();
    expect(() => EvidenceDocumentSchema.parse({ ...value, attachments: [evidence.receipt, evidence.receipt] })).toThrow();
  });

  it("requires genuine comparison pairs and preserves each run/revision label", async () => {
    const before = await seal(), after = await seal({ id: "after", source: { kind: "native-game", runId: "run-b", revision: "revision-b", entry: "index.html" } });
    const value = document(before, { kind: "comparison", mark: undefined, attachments: [before.receipt, after.receipt] });
    expect(EvidenceDocumentSchema.parse(value).attachments.map((receipt) => receipt.source)).toEqual([before.receipt.source, after.receipt.source]);
    expect(() => EvidenceDocumentSchema.parse({ ...value, attachments: [before.receipt] })).toThrow();
    expect(() => EvidenceDocumentSchema.parse({ ...value, mark: { kind: "point", x: 0, y: 0 } })).toThrow();
  });

  it.each([
    { kind: "point", x: NaN, y: 0 }, { kind: "point", x: Infinity, y: 0 }, { kind: "point", x: -0.1, y: 0 },
    { kind: "rectangle", x: 0.8, y: 0, width: 0.3, height: 1 }, { kind: "rectangle", x: 0, y: 0, width: 0, height: 1 },
  ])("rejects nonfinite, out-of-image and empty marks: %j", (mark) => expect(() => EvidenceMarkSchema.parse(mark)).toThrow());

  it("refuses model render provenance promotion, absolute paths and undeclared authority", async () => {
    const value = (await seal()).receipt;
    expect(() => EvidenceReceiptSchema.parse({ ...value, source: { kind: "model-view", association: "verified", resources: [], settings: "" } })).toThrow();
    expect(() => EvidenceReceiptSchema.parse({ ...value, source: { ...value.source, entry: "../outside.html" } })).toThrow();
    expect(() => EvidenceReceiptSchema.parse({ ...value, source: { ...value.source, entry: "https://outside" } })).toThrow();
    expect(() => EvidenceReceiptSchema.parse({ ...value, role: "owner" })).toThrow();
    expect(() => EvidenceReceiptSchema.parse({ ...value, representation: "history-thumbnail" })).toThrow();
  });
});
