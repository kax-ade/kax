/**
 * Where a chat image's bytes come from, and the one cache every surface that draws it shares.
 *
 * # Bytes come from the machine, through the daemon, never from `file://`
 *
 * A path in a transcript names a file on the **session's machine**, which is often not this one. So
 * a `file` source is read with `fs.readFile` on that machine's daemon (`workbenchFileSystem`), and
 * the daemon's `FsAuthorizer` decides — role first, then protected roots, then granted roots, after
 * `realpath` (see `crates/cadre-fs/src/authorizer.rs`). **No containment check is repeated here**,
 * for the reason `markdown/images.ts` gives: a weaker lexical copy in the client would be the one
 * people trusted. A refusal comes back as `EACCES` and is drawn as a "no permission" tile rather than
 * a broken image.
 *
 * What this module *does* insist on is narrower, and it is what makes an agent-authored `src` safe
 * to act on without a click:
 *
 * - **Only image extensions are read** (`imageMimeType`'s allowlist). `![](~/.ssh/id_ed25519)` is
 *   never a read, because the key has no image extension; the caller classifies before it asks.
 * - **A stat comes first**, and anything over {@link MAX_IMAGE_BYTES} — or a directory — is refused
 *   before a byte moves.
 * - **The MIME is the allowlist's, not the file's.** The bytes land in a `blob:` typed by extension,
 *   and an `<img>` never runs script, SVG included.
 *
 * # `blob:`, not `data:`
 *
 * The shipped CSP is `img-src 'self' data: blob:` (`src-tauri/tauri.conf.json`), so both are
 * allowed; an object URL is chosen because the same bytes are shown three times — the tile, the
 * lightbox, the right panel — and a `data:` URL would be a second base64 copy of a multi-megabyte
 * image per surface. The cache below hands every surface the one URL and revokes it once nothing
 * holds it.
 */

import { createContext, useContext, useEffect, useState } from "react";
import { MAX_IMAGE_BYTES } from "../markdown/images.js";

/** What a tile is asked to draw. */
export type ImageSource =
  /** A file on a machine. `path` is absolute and already resolved against the session's cwd. */
  | { readonly kind: "file"; readonly machineId: string; readonly path: string; readonly mime: string }
  /** Bytes a tool result carried inline, as base64. */
  | { readonly kind: "inline"; readonly mime: string; readonly base64: string }
  /** A URL this app already minted (a remote image the reader clicked to load). */
  | { readonly kind: "url"; readonly url: string };

/** One image as a gallery holds it: what to draw, and what to call it. */
export interface GalleryImage {
  readonly key: string;
  readonly source: ImageSource;
  /** The file name, or a stand-in for an inline image. */
  readonly name: string;
  /** The markdown alt text, when there was one. */
  readonly alt?: string;
  /** The machine's display name, for error messages. */
  readonly machineName?: string;
}

export type ImageFailure = "denied" | "missing" | "tooLarge" | "unavailable" | "failed";

/** A refusal with a reason a tile can say in words. */
export class ImageLoadError extends Error {
  constructor(
    readonly reason: ImageFailure,
    message: string,
  ) {
    super(message);
    this.name = "ImageLoadError";
  }
}

/** Reads a file's bytes from a machine. Injected so a jsdom test needs no workbench. */
export interface ImageReader {
  read(machineId: string, path: string): Promise<Uint8Array>;
}

/**
 * The daemon, through the workbench's per-machine filesystem seam.
 *
 * Imported lazily for the reason `openFilePath.ts` gives: a transcript must not pull the editor
 * graph in behind the first image it draws.
 */
export const daemonImageReader: ImageReader = {
  async read(machineId, path) {
    const { workbenchFileSystem } = await import("../../workbench/services.js");
    const fs = workbenchFileSystem(machineId);
    if (fs === undefined || fs.readFileBytes === undefined) {
      throw new ImageLoadError("unavailable", `no filesystem for machine ${machineId}`);
    }
    const stat = await fs.stat(path);
    if (stat.isDir) throw new ImageLoadError("failed", `${path} is a directory`);
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new ImageLoadError("tooLarge", `${path} is ${stat.size} bytes, over ${MAX_IMAGE_BYTES}`);
    }
    return fs.readFileBytes(path);
  },
};

const ReaderContext = createContext<ImageReader>(daemonImageReader);

export const ImageReaderProvider = ReaderContext.Provider;

export function useImageReader(): ImageReader {
  return useContext(ReaderContext);
}

/** Map whatever the seam threw onto the five things a tile can say. */
export function failureOf(error: unknown): ImageFailure {
  if (error instanceof ImageLoadError) return error.reason;
  // `.code` is what the daemon client sets (`FsRequestError`); a seam that only writes the errno
  // into the message — the scenarios' memory filesystem, `ENOENT: <path>` — still says which.
  const message = error instanceof Error ? error.message : "";
  const code = (error as { code?: unknown } | undefined)?.code ?? /^(E[A-Z]+):/.exec(message)?.[1];
  if (code === "EACCES" || code === "EPERM") return "denied";
  if (code === "ENOENT" || code === "ENOTDIR") return "missing";
  if (code === "EFBIG") return "tooLarge";
  if ((error as { name?: unknown } | undefined)?.name === "DaemonUnavailableError") return "unavailable";
  return "failed";
}

/** A drawn image: the URL to paint and, for a download, the bytes behind it. */
export interface LoadedImage {
  readonly url: string;
  readonly mime: string;
  /** Absent for a `url` source, whose bytes this app does not hold. */
  readonly bytes?: Uint8Array;
}

/** The cache key: one entry per file per machine, one per inline payload. */
export function sourceKey(source: ImageSource): string {
  switch (source.kind) {
    case "file":
      return `file\u0000${source.machineId}\u0000${source.path}`;
    case "inline":
      return `inline\u0000${source.mime}\u0000${source.base64}`;
    case "url":
      return `url\u0000${source.url}`;
  }
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function objectUrl(bytes: Uint8Array, mime: string): string {
  return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
}

async function load(source: ImageSource, reader: ImageReader): Promise<LoadedImage> {
  switch (source.kind) {
    case "url":
      return { url: source.url, mime: "" };
    case "inline": {
      let bytes: Uint8Array;
      try {
        bytes = decodeBase64(source.base64);
      } catch {
        throw new ImageLoadError("failed", "the inline image is not valid base64");
      }
      if (bytes.byteLength > MAX_IMAGE_BYTES) throw new ImageLoadError("tooLarge", "inline image over the ceiling");
      return { url: objectUrl(bytes, source.mime), mime: source.mime, bytes };
    }
    case "file": {
      const bytes = await reader.read(source.machineId, source.path);
      if (bytes.byteLength > MAX_IMAGE_BYTES) throw new ImageLoadError("tooLarge", `${source.path} is over the ceiling`);
      return { url: objectUrl(bytes, source.mime), mime: source.mime, bytes };
    }
  }
}

interface Entry {
  refs: number;
  promise: Promise<LoadedImage>;
  loaded?: LoadedImage;
  evict?: ReturnType<typeof setTimeout>;
}

const entries = new Map<string, Entry>();

/**
 * How long an image nobody is showing stays decoded. Long enough that closing a lightbox, or a
 * round re-mounting as the window slides, does not read the file again; short enough that a long
 * session does not hold every picture it ever drew.
 */
const LINGER_MS = 30_000;

function revoke(entry: Entry): void {
  if (entry.loaded?.url.startsWith("blob:")) URL.revokeObjectURL(entry.loaded.url);
}

/**
 * Hold an image for as long as a surface draws it. Every call must be matched by one `release`.
 *
 * A **failed** load is not cached: the reason may be transient (the machine was offline), and a
 * retry must actually retry.
 */
export function acquireImage(source: ImageSource, reader: ImageReader): { promise: Promise<LoadedImage>; release(): void } {
  const key = sourceKey(source);
  let entry = entries.get(key);
  if (entry === undefined) {
    const created: Entry = { refs: 0, promise: Promise.resolve(undefined as never) };
    created.promise = load(source, reader).then(
      (loaded) => {
        created.loaded = loaded;
        // Released while loading and already evicted: nobody will ever revoke this, so do it now.
        if (entries.get(key) !== created) revoke(created);
        return loaded;
      },
      (error: unknown) => {
        if (entries.get(key) === created) entries.delete(key);
        throw error;
      },
    );
    entries.set(key, created);
    entry = created;
  }
  if (entry.evict !== undefined) {
    clearTimeout(entry.evict);
    entry.evict = undefined;
  }
  entry.refs += 1;
  const held = entry;
  let released = false;
  return {
    promise: held.promise,
    release() {
      if (released) return;
      released = true;
      held.refs -= 1;
      if (held.refs > 0) return;
      held.evict = setTimeout(() => {
        if (held.refs > 0 || entries.get(key) !== held) return;
        entries.delete(key);
        revoke(held);
      }, LINGER_MS);
    },
  };
}

/** Test seam: drop every entry, revoking what was minted, as a fresh page would. */
export function resetImageCache(): void {
  for (const entry of entries.values()) {
    if (entry.evict !== undefined) clearTimeout(entry.evict);
    revoke(entry);
  }
  entries.clear();
}

export type ImageState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly image: LoadedImage }
  | { readonly status: "error"; readonly reason: ImageFailure; readonly detail: string };

/**
 * The state of one image, for as long as the calling component is mounted.
 *
 * `attempt` is the retry: bumping it re-acquires, and since a failure is never cached that is a
 * fresh read.
 */
export function useImage(source: ImageSource | undefined, attempt = 0): ImageState {
  const reader = useImageReader();
  const key = source === undefined ? "" : sourceKey(source);
  const [state, setState] = useState<{ key: string; state: ImageState }>({ key, state: { status: "loading" } });

  useEffect(() => {
    if (source === undefined) return;
    let live = true;
    setState({ key, state: { status: "loading" } });
    const held = acquireImage(source, reader);
    held.promise.then(
      (image) => {
        if (live) setState({ key, state: { status: "ready", image } });
      },
      (error: unknown) => {
        if (live) {
          setState({
            key,
            state: { status: "error", reason: failureOf(error), detail: error instanceof Error ? error.message : String(error) },
          });
        }
      },
    );
    return () => {
      live = false;
      held.release();
    };
    // `source` is represented by `key`; a new object with the same key is the same image.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, reader, attempt]);

  if (source === undefined) return { status: "error", reason: "unavailable", detail: "" };
  return state.key === key ? state.state : { status: "loading" };
}
