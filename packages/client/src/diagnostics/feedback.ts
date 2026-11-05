import { redactDiagnostics } from "./bundle.js";

export const FEEDBACK_TEXT_LIMIT = 20_000;
export const FEEDBACK_IMAGE_LIMIT = 5 * 1024 * 1024;
export const FEEDBACK_PIXEL_LIMIT = 16_000_000;

export interface FeedbackPicture {
  dataUrl: string;
  width: number;
  height: number;
}

/** No context is read implicitly. Only the caller's selected text enters this report. */
export function feedbackText(title: string, description: string, diagnostics?: string, homeDir?: string): string {
  return redactDiagnostics([
    "CADRE feedback", "", title.trim(), "", description.trim(),
    ...(diagnostics === undefined ? [] : ["", "--- Diagnostics ---", diagnostics]),
  ].join("\n"), homeDir);
}

export function feedbackBytes(text: string, picture: FeedbackPicture | null): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ format: "cadre-feedback/v1", text, screenshot: picture }, null, 2));
}

/** Read raster dimensions before asking a decoder to allocate the full image. */
export function feedbackDimensions(bytes: Uint8Array): { width: number; height: number } {
  const u16 = (i: number) => ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
  const u24le = (i: number) => (bytes[i] ?? 0) | ((bytes[i + 1] ?? 0) << 8) | ((bytes[i + 2] ?? 0) << 16);
  const ascii = (i: number, length: number) => String.fromCharCode(...bytes.subarray(i, i + length));
  let width = 0;
  let height = 0;
  if (bytes.length >= 24 && ascii(1, 3) === "PNG" && bytes[0] === 137 && ascii(12, 4) === "IHDR") {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    width = view.getUint32(16); height = view.getUint32(20);
  } else if (bytes[0] === 255 && bytes[1] === 216) {
    let i = 2;
    while (i + 3 < bytes.length) {
      if (bytes[i++] !== 255) throw new Error("invalid-image");
      while (bytes[i] === 255) i++;
      const marker = bytes[i++];
      if (marker === undefined || marker === 218 || marker === 217) break;
      if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
      const length = u16(i);
      if (length < 2 || i + length > bytes.length) throw new Error("invalid-image");
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
        if (length < 8) throw new Error("invalid-image");
        height = u16(i + 3); width = u16(i + 5); break;
      }
      i += length;
    }
  } else if (bytes.length >= 25 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8X" && bytes.length >= 30) {
      width = 1 + u24le(24); height = 1 + u24le(27);
    } else if (chunk === "VP8 " && bytes.length >= 30 && bytes[23] === 157 && bytes[24] === 1 && bytes[25] === 42) {
      width = ((bytes[26] ?? 0) | ((bytes[27] ?? 0) << 8)) & 16383;
      height = ((bytes[28] ?? 0) | ((bytes[29] ?? 0) << 8)) & 16383;
    } else if (chunk === "VP8L" && bytes[20] === 47) {
      width = 1 + ((bytes[21] ?? 0) | (((bytes[22] ?? 0) & 63) << 8));
      height = 1 + (((bytes[22] ?? 0) >> 6) | ((bytes[23] ?? 0) << 2) | (((bytes[24] ?? 0) & 15) << 10));
    }
  }
  if (!width || !height || width * height > FEEDBACK_PIXEL_LIMIT) throw new Error("invalid-image");
  return { width, height };
}

/** Decode and re-encode the selected raster: omit filenames, EXIF and other original metadata. */
export async function feedbackPicture(file: File): Promise<FeedbackPicture> {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > FEEDBACK_IMAGE_LIMIT || file.size === 0) {
    throw new Error("invalid-image");
  }
  feedbackDimensions(new Uint8Array(await file.arrayBuffer()));
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    if (!width || !height || width * height > FEEDBACK_PIXEL_LIMIT) throw new Error("invalid-image");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("invalid-image");
    ctx.drawImage(img, 0, 0);
    const dataUrl = canvas.toDataURL("image/png");
    if (!dataUrl.startsWith("data:image/png;base64,") || dataUrl.length > Math.ceil(FEEDBACK_IMAGE_LIMIT / 3) * 4 + 22) {
      throw new Error("invalid-image");
    }
    return { dataUrl, width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
}
