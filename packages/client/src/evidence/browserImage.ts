import { SealedEvidence, inspectEvidenceImage, type ImageHeader } from "./image.js";
import { EVIDENCE_LIMITS, EvidenceError, type EvidenceReceipt, type EvidenceDocument } from "./schema.js";
import { filmTime } from "./film.js";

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
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new EvidenceError("unavailable", "Evidence encoding failed")), representation === "history-thumbnail" ? "image/jpeg" : "image/png", .7));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const metadata: Omit<EvidenceReceipt, "image"> = { ...receipt, id: crypto.randomUUID(), representation,
      originalSha256: receipt.originalSha256 ?? receipt.image.sha256 };
    return SealedEvidence.seal(metadata, bytes, evidenceDimensions);
  } finally { bitmap.close(); }
}

/** All inputs are host-sealed retained frames. Decode one at a time to bound transient memory. */
export async function renderFilmSheet(frames: readonly SealedEvidence[], picked: SealedEvidence): Promise<SealedEvidence> {
  if (!frames.length || frames.length > EVIDENCE_LIMITS.sheetFrames) throw new EvidenceError("invalid", "Invalid film sheet inputs");
  const canvas = document.createElement("canvas"), columns = Math.min(4, frames.length), cell = 384, label = 28;
  canvas.width = columns * cell; canvas.height = Math.ceil(frames.length / columns) * (cell + label);
  const context = canvas.getContext("2d");
  if (!context) throw new EvidenceError("unavailable", "Film sheet rendering is unavailable");
  context.fillStyle = "#14191c"; context.fillRect(0, 0, canvas.width, canvas.height);
  const center = filmTime(picked.receipt);
  for (const [index, frame] of frames.entries()) {
    const receipt = frame.receipt, bitmap = await decodeEvidenceImage(frame.copyBytes(), receipt.image.mime);
    try {
      const x = (index % columns) * cell, y = Math.floor(index / columns) * (cell + label);
      const scale = Math.min(cell / bitmap.width, cell / bitmap.height), width = bitmap.width * scale, height = bitmap.height * scale;
      context.drawImage(bitmap, x + (cell - width) / 2, y + (cell - height) / 2, width, height);
      const offset = (filmTime(receipt) - center) / 1000;
      context.fillStyle = receipt.id === picked.receipt.id ? "#ff3060" : "#ffffff";
      context.font = "18px sans-serif"; context.fillText(`${offset > 0 ? "+" : ""}${offset.toFixed(2)} s${receipt.id === picked.receipt.id ? " · selected" : ""}`, x + 8, y + cell + 20);
    } finally { bitmap.close(); }
  }
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new EvidenceError("unavailable", "Film sheet encoding failed")), "image/jpeg", .8));
  const receipt = picked.receipt;
  return SealedEvidence.seal({ ...receipt, id: crypto.randomUUID(), representation: "film-sheet", originalSha256: receipt.image.sha256,
    film: { basis: receipt.gameClock ? "game-reported" : "host-elapsed", pickedId: receipt.id,
      frames: frames.map(frame => ({ id: frame.receipt.id, sha256: frame.receipt.image.sha256, timeMs: filmTime(frame.receipt), offsetMs: filmTime(frame.receipt) - center })) },
  }, new Uint8Array(await blob.arrayBuffer()), evidenceDimensions);
}
