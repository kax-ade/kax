import { Picker } from "nsh";

export interface PendingAttachment {
  id: string;
  name: string;
  payload: string;
  bytes: number;
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_CHARS[(triple >> 18) & 0x3f];
    out += B64_CHARS[(triple >> 12) & 0x3f];
    out += i + 1 < len ? B64_CHARS[(triple >> 6) & 0x3f] : "=";
    out += i + 2 < len ? B64_CHARS[triple & 0x3f] : "=";
  }
  return out;
}

/** Keep bytes in the draft. The working folder can still change before Send. */
export async function pickAttachmentsForSend(): Promise<{ files: PendingAttachment[]; error: string | null }> {
  const picked = await Picker.pickFiles({ multiple: true });
  if (!picked || picked.length === 0) {
    return { files: [], error: null };
  }

  const files: PendingAttachment[] = [];
  const errors: string[] = [];

  for (const item of picked) {
    if (!item.file || item.file.size > 32 * 1024 * 1024) {
      errors.push("Attachments are limited to 32 MB.");
      continue;
    }
    const name = item.file.name || "attachment";
    let buf: Uint8Array;
    try {
      buf = new Uint8Array(await item.file.arrayBuffer());
    } catch {
      errors.push("Could not read " + name + ".");
      continue;
    }
    if (buf.byteLength > 32 * 1024 * 1024) {
      errors.push(name + " exceeds the 32 MB limit.");
      continue;
    }
    files.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      payload: bytesToBase64(buf),
      bytes: buf.byteLength,
    });
  }

  return {
    files,
    error: errors.length > 0 ? errors.join(" ") : null,
  };
}

/**
 * Exact Tauri `withAttachments` contract (`packages/client/src/components/transcript/Transcript.tsx:143`):
 * Typed prompt text, a blank line, then one absolute staged file path per line.
 */
export function foldAttachmentPaths(text: string, attachments: readonly {path: string; id?: string; name?: string; bytes?: number}[]): string {
  const paths = attachments.map((a) => a.path).filter((p) => p.length > 0);
  if (paths.length === 0) return text;
  return text.length > 0 ? `${text}\n\n${paths.join("\n")}` : paths.join("\n");
}
