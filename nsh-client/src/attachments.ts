import { Picker } from "nsh";
import { LocalDaemon } from "kax-native";

export interface StagedAttachment {
  id: string;
  name: string;
  path: string;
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

/**
 * Mirrors Tauri's `createStagingAttachmentAdapter` + `withAttachments` (`Transcript.tsx:143`):
 * - Opens native `Picker.pickFiles({ multiple: true })`
 * - Reads each picked file's exact bytes (preserving binary images/documents & duplicate basenames)
 * - Stages each file to a unique absolute path on disk via `LocalDaemon.stageAttachment`
 */
export async function pickAndStageAttachments(
  targetDir?: string | null,
): Promise<{ staged: StagedAttachment[]; error: string | null }> {
  const picked = await Picker.pickFiles({ multiple: true });
  if (!picked || picked.length === 0) {
    return { staged: [], error: null };
  }

  const staged: StagedAttachment[] = [];
  const errors: string[] = [];

  for (const item of picked) {
    if (!item.file) {
      errors.push("Skipped a file that exceeded the maximum attachment size.");
      continue;
    }
    const name = item.file.name || "attachment";
    const buf = new Uint8Array(await item.file.arrayBuffer());
    const b64 = bytesToBase64(buf);
    const path = LocalDaemon.stageAttachment(targetDir?.trim() || null, name, b64);
    staged.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      path,
      bytes: buf.byteLength,
    });
  }

  return {
    staged,
    error: errors.length > 0 ? errors.join(" ") : null,
  };
}

/**
 * Exact Tauri `withAttachments` contract (`packages/client/src/components/transcript/Transcript.tsx:143`):
 * Typed prompt text, a blank line, then one absolute staged file path per line.
 */
export function foldAttachmentPaths(text: string, attachments: readonly StagedAttachment[]): string {
  const paths = attachments.map((a) => a.path).filter((p) => p.length > 0);
  if (paths.length === 0) return text;
  return text.length > 0 ? `${text}\n\n${paths.join("\n")}` : paths.join("\n");
}
