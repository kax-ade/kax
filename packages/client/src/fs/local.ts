import type { DirEntry, FileSystem } from "./types.js";
import { assertUnderRoot } from "./sandbox.js";
import { isTauri } from "../theme/tauriThemes.js";

async function tauri() {
  const fs = await import("@tauri-apps/plugin-fs");
  const path = await import("@tauri-apps/api/path");
  return { fs, path };
}

/** Epoch millis, or undefined when the backend has no timestamp for this file. */
function millis(when: Date | null | undefined): number | undefined {
  const value = when?.getTime();
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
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
      // VS Code's etag is mtime+size, so dropping these would leave an external
      // edit that preserves the size invisible to the conflict check.
      return {
        size: s.size,
        isDir: s.isDirectory,
        mtime: millis(s.mtime),
        // "ctime" in the provider sense is creation time; Tauri calls it birthtime.
        ctime: millis(s.birthtime),
      };
    },
    async mkdir(p) {
      const { fs } = await tauri();
      await fs.mkdir(guard(p), { recursive: true });
    },
    async delete(p, opts) {
      const { fs } = await tauri();
      await fs.remove(guard(p), { recursive: opts.recursive });
    },
    async rename(from, to, opts) {
      const { fs } = await tauri();
      const source = guard(from);
      const target = guard(to);
      // Tauri's rename() replaces an existing non-directory target unconditionally,
      // so `overwrite: false` has to be enforced here or a move would silently
      // destroy whatever it landed on. Check-then-act: the plugin exposes no
      // exclusive rename, so a file appearing between the two wins the race. A
      // case-only rename resolves to the *source* on a case-insensitive
      // filesystem, so it must not be mistaken for a clash.
      if (!opts.overwrite && source.toLowerCase() !== target.toLowerCase() && (await fs.exists(target))) {
        throw new Error(`EEXIST: file already exists, rename '${source}' -> '${target}'`);
      }
      await fs.rename(source, target);
    },
  };
}
