import type { FsErrorMsg } from "@cadre/protocol";

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  /**
   * The entry's stat, **folded into the listing** rather than fetched per entry (decisions doc
   * §2.2, condition 2). Optional: a per-entry stat may fail without failing the listing, and a
   * caller that only needs names can ask the daemon to skip it.
   */
  size?: number;
  mtime?: number;
}

/**
 * `mtime`/`ctime` are epoch milliseconds and **optional**: not every backend has
 * them, and 0 is a legitimate timestamp, so "unknown" has to stay distinguishable
 * from "the epoch". VS Code derives a file's etag from `mtime + size`, so a seam
 * that omits them makes an external edit preserving size undetectable as a
 * conflict - which is why the daemon supplies both.
 */
export interface FileStat {
  size: number;
  isDir: boolean;
  mtime?: number;
  ctime?: number;
}

export interface FileSystem {
  /** Immediate children of a directory (lazy; not recursive). */
  readDir(path: string): Promise<DirEntry[]>;
  readFile(path: string): Promise<string>;
  /**
   * The file's **bytes**, undecoded.
   *
   * Optional, and the reason it exists is images: a `.md` file that draws its own diagrams needs
   * PNG and JPEG, and `readFile` above refuses them with `EILSEQ` by design - text that is not
   * UTF-8 must fail rather than arrive as mojibake and be written back over the original. Bytes
   * have no such failure mode, so a seam that can produce them says so here and
   * `workbench/fsProvider.ts` prefers it.
   *
   * A seam that omits this stays text-only: the provider falls back to `readFile` and a binary
   * file goes on failing exactly as it did.
   *
   * **Reads only.** `writeFile` is still text, because the seam has no way to express bytes going
   * the other way and a half-widened seam would be worse than a narrow one.
   */
  readFileBytes?(path: string): Promise<Uint8Array>;
  writeFile(path: string, contents: string): Promise<void>;
  stat(path: string): Promise<FileStat>;
  /**
   * Create one directory, creating missing parents. VS Code's file service
   * already creates parents itself before calling the provider, but a seam that
   * fails on an existing parent chain is more surprising than one that does not.
   */
  mkdir(path: string): Promise<void>;
  /**
   * Remove a file or directory. `recursive: false` on a non-empty directory must
   * fail rather than silently succeed.
   */
  delete(path: string, opts: { recursive: boolean }): Promise<void>;
  /**
   * Move/rename. `overwrite: false` must fail when the target exists. A case-only
   * rename on a case-insensitive filesystem is a legitimate move, not a clash.
   */
  rename(from: string, to: string, opts: { overwrite: boolean }): Promise<void>;
}

/**
 * A filesystem failure that came back from the daemon, with its errno intact.
 *
 * `code` is the symbolic errno (`"ENOENT"`, `"EACCES"`, …) that
 * `workbench/fsProvider.ts` maps to a `FileSystemProviderError`. It is carried, never re-derived:
 * the daemon knows what the syscall said and the client does not.
 *
 * `denied` is set only for a **CADRE refusal** - a path outside every granted root, a read-only
 * role, a payload over the ceiling. Its `code` is `EACCES`, deliberately, and the daemon touched no
 * filesystem to decide it: a denied path answers identically whether or not it exists, and a
 * refusal must never surface as "missing".
 */
export class FsRequestError extends Error {
  readonly code: string;
  readonly denied?: string;
  readonly path?: string;
  readonly errno?: number;
  readonly syscall?: string;

  constructor(
    message: string,
    detail: { code: string; denied?: string; path?: string; errno?: number; syscall?: string },
  ) {
    super(message);
    this.name = "FsRequestError";
    this.code = detail.code;
    if (detail.denied !== undefined) this.denied = detail.denied;
    if (detail.path !== undefined) this.path = detail.path;
    if (detail.errno !== undefined) this.errno = detail.errno;
    if (detail.syscall !== undefined) this.syscall = detail.syscall;
  }

  static fromDetail(detail: FsErrorMsg, fallbackPath?: string): FsRequestError {
    const path = detail.path ?? fallbackPath;
    return new FsRequestError(detail.message || `${detail.code}: ${path ?? "filesystem error"}`, {
      code: detail.code,
      ...(detail.denied === undefined ? {} : { denied: detail.denied }),
      ...(path === undefined ? {} : { path }),
      ...(detail.errno === undefined ? {} : { errno: detail.errno }),
      ...(detail.syscall === undefined ? {} : { syscall: detail.syscall }),
    });
  }

  /** True when CADRE refused, rather than the operating system. */
  get isDenial(): boolean {
    return this.denied !== undefined;
  }
}

/**
 * There is no daemon to ask.
 *
 * Distinct from every errno: no daemon means no files, exactly as it means no sessions, and the
 * user has to read "not connected" rather than "no such file". The provider maps it to
 * `Unavailable`, which is what the Explorer renders as an unreachable root.
 */
export class DaemonUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonUnavailableError";
  }
}
