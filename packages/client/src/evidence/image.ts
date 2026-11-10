import { EvidenceError, EvidenceReceiptSchema, EVIDENCE_LIMITS, type EvidenceReceipt } from "./schema.js";

export interface ImageHeader { mime: "image/png" | "image/jpeg" | "image/webp"; width: number; height: number }
const invalid = (message: string): never => { throw new EvidenceError("invalid", message); };

/** Native capture remains PNG; the host encodes sampled thumbnails and sheets as JPEG. */
function checkNativeFormat(receipt: EvidenceReceipt, mime: ImageHeader["mime"]): void {
  const sampled = receipt.representation === "history-thumbnail" || receipt.representation === "film-sheet";
  if (receipt.source.kind === "native-game" && mime !== "image/png" && !(sampled && mime === "image/jpeg")) {
    invalid("Native game evidence must be PNG unless it is a sampled JPEG derivative");
  }
}

/** Bounded header admission happens before a decoder sees potentially huge dimensions. */
export function inspectEvidenceImage(bytes: Uint8Array): ImageHeader {
  if (!bytes.byteLength || bytes.byteLength > EVIDENCE_LIMITS.sourceBytes) return invalid("Image byte limit exceeded");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number, text: string) => offset + text.length <= bytes.length && [...text].every((c, i) => bytes[offset + i] === c.charCodeAt(0));
  let result: ImageHeader | undefined;
  if (bytes.length >= 33 && bytes[0] === 137 && ascii(1, "PNG\r\n\x1a\n") && view.getUint32(8) === 13 && ascii(12, "IHDR")) {
    result = { mime: "image/png", width: view.getUint32(16), height: view.getUint32(20) };
  } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 3 < bytes.length) {
      if (bytes[offset++] !== 0xff) return invalid("Invalid JPEG segment");
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xd9 || marker === 0xda || marker === undefined || offset + 2 > bytes.length) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) return invalid("Truncated JPEG segment");
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (length < 8) return invalid("Invalid JPEG dimensions");
        result = { mime: "image/jpeg", height: view.getUint16(offset + 3), width: view.getUint16(offset + 5) }; break;
      }
      offset += length;
    }
  } else if (bytes.length >= 25 && ascii(0, "RIFF") && ascii(8, "WEBP") && view.getUint32(4, true) + 8 === bytes.length) {
    const length = view.getUint32(16, true);
    if (length + 20 > bytes.length) return invalid("Truncated WebP segment");
    if (ascii(12, "VP8X") && length >= 10) {
      const u24 = (offset: number) => bytes[offset] + bytes[offset + 1] * 256 + bytes[offset + 2] * 65536;
      result = { mime: "image/webp", width: 1 + u24(24), height: 1 + u24(27) };
    } else if (ascii(12, "VP8 ") && length >= 10 && bytes[20] % 2 === 0 && ascii(23, "\x9d\x01\x2a")) {
      result = { mime: "image/webp", width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    } else if (ascii(12, "VP8L") && length >= 5 && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      result = { mime: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  if (!result) return invalid("Unsupported or malformed evidence image");
  if (result.width < 1 || result.height < 1 || result.width > EVIDENCE_LIMITS.sourceAxis || result.height > EVIDENCE_LIMITS.sourceAxis
    || result.width * result.height > EVIDENCE_LIMITS.sourcePixels) return invalid("Image pixel limit exceeded");
  return result;
}

export async function evidenceHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Host-owned immutable pixels. Neither caller buffers nor returned copies can mutate sealed bytes. */
export class SealedEvidence {
  readonly #receipt: EvidenceReceipt;
  readonly #bytes: Uint8Array;
  private constructor(receipt: EvidenceReceipt, bytes: Uint8Array) { this.#receipt = receipt; this.#bytes = bytes; }
  get receipt(): EvidenceReceipt { return structuredClone(this.#receipt); }
  copyBytes(): Uint8Array { return this.#bytes.slice(); }

  static async seal(
    metadata: Omit<EvidenceReceipt, "image">,
    input: Uint8Array,
    decode: (bytes: Uint8Array, mime: ImageHeader["mime"]) => Promise<{ width: number; height: number }>,
  ): Promise<SealedEvidence> {
    if (input.byteLength > EVIDENCE_LIMITS.sourceBytes) return invalid("Image byte limit exceeded");
    const bytes = new Uint8Array(input);
    const binding = structuredClone(metadata);
    const header = inspectEvidenceImage(bytes);
    // Validate provenance shape and representation-specific bounds before allocating a decoded bitmap.
    const admitted = EvidenceReceiptSchema.parse({ ...binding, image: { ...header, sha256: "0".repeat(64), byteLength: bytes.byteLength } });
    checkNativeFormat(admitted, header.mime);
    const decoded = await decode(bytes.slice(), header.mime);
    if (decoded.width !== header.width || decoded.height !== header.height) return invalid("Decoded dimensions differ from image header");
    const receipt = { ...admitted, image: { ...admitted.image, sha256: await evidenceHash(bytes) } };
    return new SealedEvidence(receipt, bytes);
  }

  /** Revalidates stored shape, digest and header; storage is never accepted as capture authority. */
  static async restore(metadata: unknown, input: Uint8Array): Promise<SealedEvidence> {
    const receipt = EvidenceReceiptSchema.parse(metadata);
    if (input.byteLength !== receipt.image.byteLength) return invalid("Saved evidence byte length differs");
    const bytes = new Uint8Array(input);
    const header = inspectEvidenceImage(bytes);
    if (header.width !== receipt.image.width || header.height !== receipt.image.height || header.mime !== receipt.image.mime
      || await evidenceHash(bytes) !== receipt.image.sha256) return invalid("Saved evidence integrity check failed");
    checkNativeFormat(receipt, header.mime);
    return new SealedEvidence(receipt, bytes);
  }
}
