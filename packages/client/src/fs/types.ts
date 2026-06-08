export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface FileSystem {
  /** Immediate children of a directory (lazy; not recursive). */
  readDir(path: string): Promise<DirEntry[]>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, contents: string): Promise<void>;
  stat(path: string): Promise<{ size: number; isDir: boolean }>;
}

export class RemoteUnsupportedError extends Error {
  constructor(machineId: string) {
    super(`remote file access not supported yet (session on machine "${machineId}")`);
    this.name = "RemoteUnsupportedError";
  }
}
