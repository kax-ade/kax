import { SealedEvidence, inspectEvidenceImage, type ImageHeader } from "./image.js";
import { EVIDENCE_LIMITS, EvidenceError, type EvidenceReceipt, type EvidenceDocument } from "./schema.js";

/** Decodes admitted bytes, never arbitrary URLs or a plugin-provided decoder. */
export async function decodeEvidenceImage(bytes: Uint8Array, mime: ImageHeader["mime"]): Promise<ImageBitmap> {
  inspectEvidenceImage(bytes);
  return createImageBitmap(new Blob([new Uint8Array(bytes)], { type: mime }), { imageOrientation: "none" });
}
export async function evidenceDimensions(bytes: Uint8Array, mime: ImageHeader["mime"]): Promise<{ width: number; height: number }> {
  const bitmap = await decodeEvidenceImage(bytes, mime);
  try { return { width: bitmap.width, height: bitmap.height }; } finally { bitmap.close(); }
}

/** Host-generated pixels. Originals remain independent immutable receipts. */
export async function renderEvidenceDerivative(
  source: SealedEvidence, representation: "history-thumbnail" | "send-derivative",
  mark?: EvidenceDocument["mark"],
): Promise<SealedEvidence> {
  const receipt = source.receipt;
  const bitmap = await decodeEvidenceImage(source.copyBytes(), receipt.image.mime);
  try {
    const axis = representation === "history-thumbnail" ? EVIDENCE_LIMITS.thumbnailAxis : EVIDENCE_LIMITS.imageAxis;
    const scale = Math.min(1, axis / bitmap.width, axis / bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new EvidenceError("unavailable", "Evidence image rendering is unavailable");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (mark) {
      context.strokeStyle = "#ff3060"; context.lineWidth = Math.max(2, canvas.width / 300);
      if (mark.kind === "point") { context.beginPath(); context.arc(mark.x * canvas.width, mark.y * canvas.height, Math.max(6, canvas.width / 80), 0, 2 * Math.PI); context.stroke(); }
      else context.strokeRect(mark.x * canvas.width, mark.y * canvas.height, mark.width * canvas.width, mark.height * canvas.height);
    }
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new EvidenceError("unavailable", "Evidence encoding failed")), "image/png"));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const metadata: Omit<EvidenceReceipt, "image"> = { ...receipt, id: crypto.randomUUID(), representation,
      originalSha256: receipt.originalSha256 ?? receipt.image.sha256 };
    return SealedEvidence.seal(metadata, bytes, evidenceDimensions);
  } finally { bitmap.close(); }
}
