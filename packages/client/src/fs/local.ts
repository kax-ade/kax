import type { DirEntry, FileSystem } from "./types.js";
import { assertUnderRoot } from "./sandbox.js";
import { isTauri } from "../theme/tauriThemes.js";

async function tauri() {
  const fs = await import("@tauri-apps/plugin-fs");
  const path = await import("@tauri-apps/api/path");
  return { fs, path };
}

export function createLocalFileSystem(root: string): FileSystem {
  function guard(p: string): string {
    if (!isTauri()) throw new Error("local filesystem unavailable outside Tauri");
    return assertUnderRoot(root, p);
  }
  return {
    async readDir(p) {
      const dir = guard(p);
      const { fs, path } = await tauri();
      const entries = await fs.readDir(dir);
      const out: DirEntry[] = [];
      for (const e of entries) {
        out.push({ name: e.name, path: await path.join(dir, e.name), isDir: !!e.isDirectory });
      }
      out.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
      return out;
    },
    async readFile(p) {
      const { fs } = await tauri();
      return fs.readTextFile(guard(p));
    },
    async writeFile(p, contents) {
      const { fs } = await tauri();
      await fs.writeTextFile(guard(p), contents);
    },
    async stat(p) {
      const { fs } = await tauri();
      const s = await fs.stat(guard(p));
      return { size: s.size, isDir: s.isDirectory };
    },
  };
}
