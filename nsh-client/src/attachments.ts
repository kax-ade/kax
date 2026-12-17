import { LocalDaemon } from "kax-native";
import { Picker, type InputRef, type PasteEvent } from "nsh";
import { isVideoReference, videoReferencePrompt } from "../../packages/client/src/components/transcript/videoReference";
import { usesWindowsPaths } from "../../packages/protocol/src/paths";

export const MAX_ATTACHMENT_BYTES=32*1024*1024;

export interface PendingAttachment {
  id: string;
  name: string;
  payload: string;
  bytes: number;
  type?: string;
}

export function isVideo(file: PendingAttachment) {
  return isVideoReference({name:file.name, type:file.type ?? ""});
}

export function attachmentReference(file: PendingAttachment, path: string, cwd: string, style?: string) {
  const windows = usesWindowsPaths(style === "windows" || style === "posix" ? style : undefined, cwd);
  const shellPath = windows ? path.replace(/\//g, "\\") : path;
  return isVideo(file) ? videoReferencePrompt({name:file.name, size:file.bytes}, shellPath) : shellPath;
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

  return readAttachments(picked.map(item=>item.file));
}

// Report mode lets media pastes suppress their HTML/text fallback. Reinsert
// plain text through the native input to keep selection and undo behavior.
export function pasteIntoComposer(event:PasteEvent, input:InputRef|undefined, attach:((files:(File|undefined)[])=>void)|undefined) {
  if(attach) {
    const media=(f:Pick<File,"name"|"type">)=>f.type.startsWith("image/") || isVideoReference(f);
    const files=event.files.filter(media);
    const oversized=event.tooLarge.filter(media);
    if(files.length || oversized.length) {
      attach([...files,...oversized.map(()=>undefined)]);
      return;
    }
  }
  if(event.text) input?.insertText(event.text);
}

function attachmentId() {
  return Date.now()+"-"+Math.random().toString(36).slice(2,8);
}

export async function readDroppedAttachments({uris,mimeTypes}:{uris:string[];mimeTypes:string[]}) {
  const files:PendingAttachment[]=[];
  const errors:string[]=[];
  for(const [i,uri] of uris.entries()) {
    try {
      const data=JSON.parse(await LocalDaemon.droppedAttachment(uri));
      files.push({...data,id:attachmentId(),type:mimeTypes[i]});
    } catch(error) {
      errors.push(error instanceof Error?error.message:"Could not read dropped file.");
    }
  }
  return {files,error:[...new Set(errors)].join(" ")||null};
}

export async function readAttachments(picked: readonly (File|null|undefined)[]) {
  const files: PendingAttachment[] = [];
  const errors: string[] = [];

  for (const file of picked) {
    if (!file || file.size > MAX_ATTACHMENT_BYTES) {
      errors.push("Attachments are limited to 32 MB.");
      continue;
    }
    const name = file.name || "attachment";
    let buf: Uint8Array;
    try {
      buf = new Uint8Array(await file.arrayBuffer());
    } catch {
      errors.push("Could not read " + name + ".");
      continue;
    }
    if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
      errors.push(name + " exceeds the 32 MB limit.");
      continue;
    }
    files.push({
      id: attachmentId(),
      name,
      type: file.type,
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
 * Typed prompt text, a blank line, then each staged path or video reference in order.
 */
export function foldAttachmentPaths(text: string, attachments: readonly {path: string; id?: string; name?: string; bytes?: number}[]): string {
  const paths = attachments.map((a) => a.path).filter((p) => p.length > 0);
  if (paths.length === 0) return text;
  return text.length > 0 ? `${text}\n\n${paths.join("\n")}` : paths.join("\n");
}
