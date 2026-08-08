export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
}

/**
 * `mtime`/`ctime` are epoch milliseconds and **optional**: not every backend has
 * them, and 0 is a legitimate timestamp, so "unknown" has to stay distinguishable
 * from "the epoch". VS Code derives a file's etag from `mtime + size`, so a seam
 * that omits them makes an external edit preserving size undetectable as a
 * conflict - which is why `local.ts` supplies both.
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

export class RemoteUnsupportedError extends Error {
  constructor(machineId: string) {
    super(`remote file access not supported yet (session on machine "${machineId}")`);
    this.name = "RemoteUnsupportedError";
  }
}
