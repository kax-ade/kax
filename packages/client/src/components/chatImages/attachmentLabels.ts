import type { MessageKey } from "../../i18n/messageKey.js";

/** The reasons the producer names (`crates/kax-adapter/src/media.rs`), and one for anything newer. */
const MISSING_KEYS = {
  "too-large": "session.images.notKept.tooLarge",
  "over-budget": "session.images.notKept.overBudget",
  unreadable: "session.images.notKept.unreadable",
  remote: "session.images.notKept.remote",
  malformed: "session.images.notKept.malformed",
} as const satisfies Record<string, MessageKey>;

export function missingKey(reason: string): MessageKey {
  return (MISSING_KEYS as Record<string, MessageKey>)[reason] ?? "session.images.notKept.other";
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The extension a saved file gets when the attachment carries no name of its own. */
export function extensionOf(mediaType: string): string {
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
