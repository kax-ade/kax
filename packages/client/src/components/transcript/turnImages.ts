/**
 * The images a round **produced**, read off its tool calls.
 *
 * Pure, like `rounds.ts`: no React, no filesystem. What this decides is *which* things are images,
 * and that is a table of vendor shapes that is easy to get subtly wrong, so it is a table-driven
 * test rather than something to spot in a screenshot. Reading the bytes is `chatImages/`' job.
 *
 * # The three shapes
 *
 * - **A file the agent wrote.** `Write` (Claude) with an image extension in `file_path`, once the
 *   call has come back without an error — a call still in flight has written nothing yet.
 * - **A generated image.** Codex's `image_generation` call, whose result is the `saved_path` the
 *   adapter forwards instead of the base64 (`codex_tail/normalize.rs`, `image_generation_end`).
 * - **An image content block in a tool result.** Claude's `{type:"image", source:{type:"base64",
 *   media_type, data}}` and MCP's `{type:"image", data, mimeType}`, either as the result itself or
 *   as the JSON string the Claude normalizers stringify an array result into.
 *
 * Paths are returned **as written**. Resolving a relative one needs the session's cwd, which is the
 * transcript's to know (`FileLinkHost.scope`), not this module's.
 */

import { imageMimeType, MAX_IMAGE_BYTES } from "../markdown/images.js";
import type { CadreAttachment } from "./convert.js";

/** One image a round produced. */
export type TurnImage =
  | {
      readonly kind: "file";
      /** Stable within a round: the same file written twice is one image. */
      readonly key: string;
      /** As the tool call wrote it — absolute in practice, but not resolved here. */
      readonly path: string;
      readonly name: string;
      /** Explicit image MIME when known from vendor metadata (fallback for extensionless files). */
      readonly mime?: string;
    }
  | {
      readonly kind: "inline";
      readonly key: string;
      readonly mime: string;
      /** Base64, undecoded. Decoding is deferred to the tile that draws it. */
      readonly base64: string;
      readonly name: string;
    };

/** What this module reads of a message part. Structural, like `rounds.ts`'s readers. */
interface ToolCallLike {
  readonly type?: unknown;
  readonly toolCallId?: unknown;
  readonly toolName?: unknown;
  readonly argsText?: unknown;
  readonly result?: unknown;
  readonly isError?: unknown;
  /** `cadre.attachments`: media an archive carried beside the result (`convert.ts`'s `stampOutcome`). */
  readonly providerMetadata?: unknown;
}

/** The attachments a part's metadata carries, as `convert.ts` stamped them. */
export function partAttachments(providerMetadata: unknown): readonly CadreAttachment[] {
  if (typeof providerMetadata !== "object" || providerMetadata === null) return [];
  const cadre = (providerMetadata as { cadre?: unknown }).cadre;
  if (typeof cadre !== "object" || cadre === null) return [];
  const attachments = (cadre as { attachments?: unknown }).attachments;
  return Array.isArray(attachments) ? (attachments as readonly CadreAttachment[]) : [];
}

/**
 * The attachments that are images this module can draw: bytes present, and a MIME in the same
 * {@link INLINE_MIMES} an inline block may claim. A file of any other kind, and an image the
 * archive did not keep, are the caller's to show some other way.
 */
export function attachmentImages(attachments: readonly CadreAttachment[], keyPrefix: string, label: string): TurnImage[] {
  const out: TurnImage[] = [];
  for (const attachment of attachments) {
    const mime = attachment.mediaType.toLowerCase();
    const base64 = attachment.base64;
    if (base64 === undefined || !INLINE_MIMES.has(mime)) continue;
    if (base64.length === 0 || base64.length > MAX_BASE64_CHARS) continue;
    out.push({
      kind: "inline",
      key: `${keyPrefix}:${out.length + 1}`,
      mime,
      base64,
      name: attachment.name ?? `${label} #${out.length + 1}`,
    });
  }
  return out;
}

/** Whether {@link attachmentImages} would draw this attachment. */
export function isDrawnImage(attachment: CadreAttachment): boolean {
  return attachmentImages([attachment], "probe", "probe").length > 0;
}

/** Whether `mime` is in the allowlist of image MIME types this client draws. */
export function isInlineImageMime(mime: string): boolean {
  return INLINE_MIMES.has(mime.toLowerCase());
}

/**
 * Whether an attachment (inline base64 or file-backed path) should render as an image thumbnail
 * in `ImageStrip` rather than as a file chip in `AttachedFiles`.
 */
export function isImageAttachment(attachment: CadreAttachment): boolean {
  if (attachment.path !== undefined) {
    const mime = attachment.mediaType.toLowerCase();
    return mime === "image/*" || INLINE_MIMES.has(mime) || imageMimeType(attachment.path) !== undefined;
  }
  return isDrawnImage(attachment);
}

/** Tools whose `file_path` / `path` argument is a file they wrote whole. */
const WRITE_TOOLS = new Set(["Write", "write_file", "write_to_file", "create_file"]);

/** Tools whose result is the path of an image they generated. */
const GENERATE_TOOLS = new Set(["image_generation"]);

/**
 * MIME types an inline block may claim. The set `images.ts` draws, and no wider: the MIME in a
 * `blob:` is what the browser believes, so a block claiming `text/html` is refused, not painted.
 */
const INLINE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/svg+xml"]);

/** Base64 is 4/3 the size of what it encodes; past this the decoded image is over the ceiling. */
const MAX_BASE64_CHARS = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4;

/** The last path segment, for a tile's label. Both separators, because the machine may be Windows. */
export function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
}

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function writtenPath(call: ToolCallLike): string | undefined {
  const args = parseJson(call.argsText);
  if (typeof args !== "object" || args === null) return undefined;
  const record = args as Record<string, unknown>;
  const path = record["file_path"] ?? record["path"] ?? record["Path"] ?? record["TargetFile"];
  return typeof path === "string" && path.length > 0 ? path : undefined;
}

/** The content blocks a result carries, whichever of the three spellings it arrived in. */
function blocksOf(result: unknown): readonly unknown[] {
  const value = typeof result === "string" ? parseJson(result) : result;
  if (Array.isArray(value)) return value;
  if (typeof value === "object" && value !== null) {
    const content = (value as { content?: unknown }).content;
    if (Array.isArray(content)) return content;
  }
  return [];
}

function inlineOf(block: unknown): { mime: string; base64: string } | undefined {
  if (typeof block !== "object" || block === null) return undefined;
  const record = block as Record<string, unknown>;
  if (record["type"] !== "image") return undefined;
  // Claude: `source: { type: "base64", media_type, data }`.
  const source = record["source"];
  let mime: unknown;
  let data: unknown;
  if (typeof source === "object" && source !== null) {
    const s = source as Record<string, unknown>;
    if (s["type"] !== "base64") return undefined;
    mime = s["media_type"];
    data = s["data"];
  } else {
    // MCP: `{ type: "image", data, mimeType }`.
    mime = record["mimeType"];
    data = record["data"];
  }
  if (typeof mime !== "string" || typeof data !== "string") return undefined;
  const normalized = mime.toLowerCase();
  if (!INLINE_MIMES.has(normalized)) return undefined;
  if (data.length === 0 || data.length > MAX_BASE64_CHARS) return undefined;
  return { mime: normalized, base64: data };
}

/**
 * Every image the given parts produced, in the order they were produced, a file written twice
 * counted once (at its first position — the tile reads the file as it is now either way).
 */
export function imagesOfParts(parts: readonly unknown[]): TurnImage[] {
  const out: TurnImage[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    for (const image of imagesOfPart(part)) {
      if (seen.has(image.key)) continue;
      seen.add(image.key);
      out.push(image);
    }
  }
  return out;
}

/**
 * One part's images, remembered per part object.
 *
 * `splitRounds` runs on every event, over every part in the window, and a finished tool call's
 * result is a string that may be megabytes of JSON. Parsing it again per streamed token is the cost
 * the window exists to keep off the hot path, so the answer is kept against the part — which
 * `createMessageMemo` reuses exactly when it is unchanged (see `indexRounds`' cache for the same
 * argument). A `WeakMap`, so a superseded part takes its entry with it.
 */
const PART_IMAGES = new WeakMap<object, readonly TurnImage[]>();
const NONE: readonly TurnImage[] = [];

function imagesOfPart(part: unknown): readonly TurnImage[] {
  if (typeof part !== "object" || part === null) return NONE;
  const cached = PART_IMAGES.get(part);
  if (cached !== undefined) return cached;
  const found = computeImagesOfPart(part as ToolCallLike);
  // Only a settled call is cached: one still in flight gets its result later, on the same object
  // if the library mutates rather than replaces it.
  if ((part as ToolCallLike).result !== undefined) PART_IMAGES.set(part, found);
  return found;
}

function computeImagesOfPart(call: ToolCallLike): readonly TurnImage[] {
  const out: TurnImage[] = [];
  const push = (image: TurnImage) => out.push(image);
  if (call.type !== "tool-call") return NONE;
  const name = typeof call.toolName === "string" ? call.toolName : "";
  const done = call.result !== undefined && call.isError !== true;
  if (!done) return NONE;

  if (WRITE_TOOLS.has(name)) {
    const path = writtenPath(call);
    if (path !== undefined && imageMimeType(path) !== undefined) {
      push({ kind: "file", key: `file:${path}`, path, name: baseName(path) });
    }
    return out;
  }
  // What an archive carried beside the result — a screenshot whose output says only
  // `[input_image]`, a generated picture whose path names a machine this page cannot read. The
  // bytes are here, so they win over the path: an archive has no daemon to read the path through.
  const attached = attachmentImages(
    partAttachments(call.providerMetadata),
    `attached:${typeof call.toolCallId === "string" ? call.toolCallId : "tool"}`,
    name || "tool",
  );
  for (const image of attached) push(image);
  if (GENERATE_TOOLS.has(name) && attached.length > 0) return out;
  if (GENERATE_TOOLS.has(name)) {
    const path = typeof call.result === "string" ? call.result.trim() : "";
    if (path.length > 0 && imageMimeType(path) !== undefined) {
      push({ kind: "file", key: `file:${path}`, path, name: baseName(path) });
    }
    return out;
  }
  // Cheap refusal before a parse: a result with no `"image"` in it has no image block.
  if (typeof call.result === "string" && !call.result.includes('"image"')) return out.length > 0 ? out : NONE;
  const id = typeof call.toolCallId === "string" ? call.toolCallId : "tool";
  let index = 0;
  for (const block of blocksOf(call.result)) {
    const inline = inlineOf(block);
    if (inline === undefined) continue;
    index += 1;
    push({
      kind: "inline",
      key: `inline:${id}:${index}`,
      mime: inline.mime,
      base64: inline.base64,
      name: `${name || "tool"} #${index}`,
    });
  }
  return out;
}

/**
 * Image attachments the reader sent, split off the end of their message.
 *
 * `withAttachments` (`Transcript.tsx`) appends each staged file's absolute path on a line of its
 * own after a blank line, under `<cwd>/.cadre/attachments/`. Those trailing lines are what this
 * recognises — **only** those: a path the person typed mid-sentence is prose, and a path under any
 * other directory is not something this app staged. Everything else stays text.
 */
export function splitAttachmentImages(text: string): { text: string; paths: string[] } {
  const lines = text.split("\n");
  // The whole trailing block of staged files, whatever their type: an attached PDF after an image
  // must not hide the image. Only the images leave the text; the rest stay as the paths they were.
  let start = lines.length;
  while (start > 0 && isStaged((lines[start - 1] ?? "").trim())) start -= 1;
  if (start === lines.length) return { text, paths: [] };
  const block = lines.slice(start).map((line) => line.trim());
  const paths = block.filter((line) => imageMimeType(line) !== undefined);
  if (paths.length === 0) return { text, paths: [] };
  const rest = block.filter((line) => imageMimeType(line) === undefined);
  const head = lines.slice(0, start).join("\n").trimEnd();
  const kept = rest.length === 0 ? head : head.length === 0 ? rest.join("\n") : `${head}\n\n${rest.join("\n")}`;
  return { text: kept, paths };
}

function isStaged(line: string): boolean {
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(line)) return false;
  return /[\\/]\.cadre[\\/]attachments[\\/][^\\/]+$/.test(line);
}

/** What {@link imagesOfToolCall} reads of a tool row's view. Structural, so this stays row-agnostic. */
export interface ToolCallImageSource {
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly output: string;
  readonly result?: unknown;
  readonly running: boolean;
  readonly failed: boolean;
  /** Media an archive carried beside the result. */
  readonly attachments?: readonly CadreAttachment[];
}

const VIEW_IMAGES = new WeakMap<object, readonly TurnImage[]>();

/**
 * The images one tool call produced, for its own row — the same rules as the per-turn strip, read
 * off the row's view. Remembered per view object, because a row extension's `matches` runs on every
 * render and the view is memoised by the row for exactly as long as the call is unchanged.
 */
export function imagesOfToolCall(call: ToolCallImageSource): readonly TurnImage[] {
  if (call.running || call.failed) return NONE;
  const cached = VIEW_IMAGES.get(call);
  if (cached !== undefined) return cached;
  let argsText: string;
  try {
    argsText = JSON.stringify(call.input ?? {}) ?? "";
  } catch {
    argsText = "";
  }
  const part = {
    type: "tool-call",
    ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
    toolName: call.toolName,
    argsText,
    result: call.result ?? call.output,
    isError: false,
    ...(call.attachments === undefined ? {} : { providerMetadata: { cadre: { attachments: call.attachments } } }),
  };
  const raw = computeImagesOfPart(part);
  const found = raw.length === 0 && part.result !== call.output ? computeImagesOfPart({ ...part, result: call.output }) : raw;
  const path = found.length === 0 && /^(?:functions\.)?view_image$/u.test(call.toolName)
    ? writtenPath({ argsText }) : undefined;
  const images: readonly TurnImage[] = path !== undefined && imageMimeType(path) !== undefined
    ? [{ kind: "file", key: `file:${path}`, path, name: baseName(path) }] : found;
  VIEW_IMAGES.set(call, images);
  return images;
}
