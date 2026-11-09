/**
 * The attachments of a turn that are not drawn as images: a file the person attached (a PDF, a
 * text document), and any image or file the archive did not keep.
 *
 * Only an archive produces these (`crypto/portable-transcript.ts` adds `data.attachments`), because
 * only an archive carries the bytes of what was pasted. The images among them are drawn by the
 * gallery as every other image is; this is the rest, so that a turn with something attached never
 * reads as a turn with nothing attached.
 *
 * A file is saved through the same export path the lightbox uses for an image. A missing one says
 * why it is missing, in the reader's language, and offers nothing to click.
 */

import { FileText, FileX } from "lucide-react";

import { useT, type MessageKey } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING } from "../ui/focus.js";
import type { CadreAttachment } from "../transcript/convert.js";
import { decodeBase64 } from "./source.js";

/** The reasons the producer names (`crates/cadre-adapter/src/media.rs`), and one for anything newer. */
const MISSING_KEYS = {
  "too-large": "session.images.notKept.tooLarge",
  "over-budget": "session.images.notKept.overBudget",
  unreadable: "session.images.notKept.unreadable",
  remote: "session.images.notKept.remote",
  malformed: "session.images.notKept.malformed",
} as const satisfies Record<string, MessageKey>;

function missingKey(reason: string): MessageKey {
  return (MISSING_KEYS as Record<string, MessageKey>)[reason] ?? "session.images.notKept.other";
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The extension a saved file gets when the attachment carries no name of its own. */
function extensionOf(mediaType: string): string {
  const known: Record<string, string> = {
    "application/pdf": "pdf",
    "text/plain": "txt",
    "text/markdown": "md",
    "application/json": "json",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
  };
  return known[mediaType] ?? "bin";
}

export function AttachedFiles({ attachments, className }: { attachments: readonly CadreAttachment[]; className?: string }) {
  const t = useT();
  if (attachments.length === 0) return null;
  return (
    <ul data-attached-files aria-label={t("session.images.files")} className={cn("flex flex-wrap gap-1.5", className)}>
      {attachments.map((attachment, index) => {
        const fallback = attachment.mediaType.startsWith("image/") ? t("session.images.imageFallback") : t("session.images.fileFallback");
        const name = attachment.name ?? `${fallback}.${extensionOf(attachment.mediaType)}`;
        const detail = [attachment.mediaType, attachment.size === undefined ? undefined : formatSize(attachment.size)]
          .filter((part) => part !== undefined)
          .join(" · ");
        const base64 = attachment.base64;
        return (
          <li
            key={attachment.id ?? `${index}:${name}`}
            className="flex max-w-full items-center gap-1.5 rounded-md bg-accent px-2 py-1 text-xs text-muted-foreground"
          >
            {base64 === undefined ? (
              <FileX aria-hidden className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <FileText aria-hidden className="h-3.5 w-3.5 shrink-0" />
            )}
            {base64 === undefined ? (
              <span className="min-w-0 truncate" title={detail}>
                {name} — {t(missingKey(attachment.missing ?? ""))}
              </span>
            ) : (
              <button
                type="button"
                className={cn("min-w-0 truncate text-foreground underline-offset-2 hover:underline", FOCUS_RING)}
                title={detail}
                aria-label={t("session.images.saveFile", { name })}
                onClick={() => {
                  void import("../../platform/studio-export.js").then(({ saveStudioExport }) =>
                    saveStudioExport(name, attachment.mediaType, decodeBase64(base64)),
                  );
                }}
              >
                {name}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
