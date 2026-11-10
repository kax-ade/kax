// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { evidenceHash, inspectEvidenceImage, SealedEvidence } from "./image.js";
import { decoder, deferred, metadata, png, seal } from "./test-support.js";

describe("host evidence sealing", () => {
  it("freezes input pixels, metadata and decoder inputs before async work", async () => {
    const bytes = png(), binding = metadata(), gate = deferred<{ width: number; height: number }>();
    const expectedHash = await evidenceHash(bytes);
    const pending = SealedEvidence.seal(binding, bytes, async (copy) => { copy.fill(0); return gate.promise; });
    bytes.fill(0); binding.scope = { ...binding.scope, machineIdentity: "changed" }; binding.frameGeneration = "changed";
    gate.resolve({ width: 1, height: 1 });
    const evidence = await pending;
    const receipt = evidence.receipt; receipt.scope.machineIdentity = "changed-again";
    evidence.copyBytes().fill(0);
    expect(evidence.receipt.scope.machineIdentity).toBe("pin-a");
    expect(evidence.receipt.frameGeneration).toBe("frame-a");
    expect(await evidenceHash(evidence.copyBytes())).toBe(expectedHash);
  });

  it("rejects oversized pixel headers before calling the decoder", async () => {
    const bytes = png(); new DataView(bytes.buffer).setUint32(16, 8193);
    const decode = vi.fn(decoder);
    await expect(SealedEvidence.seal(metadata(), bytes, decode)).rejects.toThrow("pixel limit");
    expect(decode).not.toHaveBeenCalled();
    new DataView(bytes.buffer).setUint32(16, 8192); new DataView(bytes.buffer).setUint32(20, 8192);
    expect(() => inspectEvidenceImage(bytes)).toThrow("pixel limit");
    new DataView(bytes.buffer).setUint32(16, 4096); new DataView(bytes.buffer).setUint32(20, 1);
    await expect(SealedEvidence.seal(metadata(), bytes, decode)).rejects.toThrow("bounds");
    expect(decode).not.toHaveBeenCalled();
  });

  it("checks decoded dimensions and stored hashes instead of trusting declared metadata", async () => {
    await expect(SealedEvidence.seal(metadata(), png(), async () => ({ width: 2, height: 1 }))).rejects.toThrow("Decoded dimensions");
    const evidence = await seal();
    const corrupt = evidence.copyBytes(); corrupt[40] ^= 1;
    await expect(SealedEvidence.restore(evidence.receipt, corrupt)).rejects.toThrow("integrity");
    await expect(SealedEvidence.restore({ ...evidence.receipt, image: { ...evidence.receipt.image, width: 2 } }, evidence.copyBytes())).rejects.toThrow("integrity");
  });

  it("retains large authorized originals separately from bounded derivatives", async () => {
    const bytes = png(); new DataView(bytes.buffer).setUint32(16, 4096);
    const source = { kind: "image" as const, path: "art/background.png", revision: "asset-revision" };
    const original = await seal({ source }, bytes);
    expect(original.receipt.image.width).toBe(4096);
    await expect(seal({ source, representation: "send-derivative", originalSha256: original.receipt.image.sha256 }, bytes)).rejects.toThrow("bounds");
    const derivative = await seal({ source, representation: "send-derivative", originalSha256: original.receipt.image.sha256 });
    expect(derivative.receipt.originalSha256).toBe(original.receipt.image.sha256);
    expect(derivative.receipt.image.sha256).not.toBe(original.receipt.image.sha256);
  });

  it.each([
    ["seal", "history-thumbnail"], ["restore", "history-thumbnail"],
    ["seal", "film-sheet"], ["restore", "film-sheet"],
  ] as const)("%s admits native JPEG %s pixels", async (operation, representation) => {
    const bytes = Uint8Array.from([255, 216, 255, 192, 0, 8, 8, 0, 2, 0, 3, 1]);
    const originalSha256 = "a".repeat(64);
    const binding = metadata({ representation, originalSha256,
      ...(representation === "film-sheet" ? { film: { basis: "host-elapsed" as const, pickedId: "selected-frame",
        frames: [{ id: "selected-frame", sha256: originalSha256, timeMs: 1, offsetMs: 0 }] } } : {}),
    });
    const stored = { ...binding, image: { ...inspectEvidenceImage(bytes), byteLength: bytes.length, sha256: await evidenceHash(bytes) } };
    const evidence = operation === "restore" ? await SealedEvidence.restore(stored, bytes) : await SealedEvidence.seal(binding, bytes, decoder);
    expect(evidence.copyBytes()).toEqual(bytes);
    expect(evidence.receipt).toEqual(stored);
  });

  it.each(["original", "send-derivative"] as const)("still requires native PNG %s pixels", async (representation) => {
    const bytes = Uint8Array.from([255, 216, 255, 192, 0, 8, 8, 0, 2, 0, 3, 1]);
    const binding = metadata({ representation, ...(representation === "send-derivative" ? { originalSha256: "a".repeat(64) } : {}) });
    const decode = vi.fn(decoder);
    await expect(SealedEvidence.seal(binding, bytes, decode)).rejects.toThrow("Native game evidence must be PNG");
    expect(decode).not.toHaveBeenCalled();
    await expect(SealedEvidence.restore({ ...binding, image: { ...inspectEvidenceImage(bytes), byteLength: bytes.length, sha256: await evidenceHash(bytes) } }, bytes))
      .rejects.toThrow("Native game evidence must be PNG");
  });

  it("admits bounded JPEG and all three WebP headers, refusing truncated or unsupported formats", () => {
    const jpeg = Uint8Array.from([255, 216, 255, 192, 0, 8, 8, 0, 2, 0, 3, 1]);
    expect(inspectEvidenceImage(jpeg)).toEqual({ mime: "image/jpeg", width: 3, height: 2 });
    for (const kind of ["VP8X", "VP8 ", "VP8L"]) {
      const bytes = new Uint8Array(30), view = new DataView(bytes.buffer);
      bytes.set(Buffer.from("RIFF")); view.setUint32(4, 22, true); bytes.set(Buffer.from("WEBP"), 8); bytes.set(Buffer.from(kind), 12); view.setUint32(16, 10, true);
      if (kind === "VP8 ") { bytes.set([157, 1, 42], 23); view.setUint16(26, 1, true); view.setUint16(28, 1, true); }
      if (kind === "VP8L") bytes[20] = 47;
      expect(inspectEvidenceImage(bytes)).toEqual({ mime: "image/webp", width: 1, height: 1 });
      view.setUint32(16, 100, true);
      expect(() => inspectEvidenceImage(bytes)).toThrow("Truncated");
    }
    expect(() => inspectEvidenceImage(new Uint8Array([71, 73, 70, 56, 57, 97]))).toThrow("Unsupported");
  });
});
