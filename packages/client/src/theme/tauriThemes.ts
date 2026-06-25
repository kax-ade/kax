import type { ThemeFileReader } from "./load.js";
import type { Theme } from "./schema.js";

export type { ThemeFileReader } from "./load.js";

async function tauri() {
  const fs = await import("@tauri-apps/plugin-fs");
  const path = await import("@tauri-apps/api/path");
  return { fs, path };
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function themesDir(): Promise<string> {
  const { path } = await tauri();
  return path.join(await path.appConfigDir(), "themes");
}

export function tauriThemeReader(): ThemeFileReader {
  return {
    async listJsonFiles() {
      if (!isTauri()) throw new Error("not running under Tauri");
      const { fs, path } = await tauri();
      const dir = await themesDir();
      try {
        await fs.mkdir(dir, { recursive: true });
      } catch {
        /* already exists */
      }
      const entries = await fs.readDir(dir);
      const out: { name: string; contents: string }[] = [];
      for (const entry of entries) {
        if (!entry.isFile || !entry.name.endsWith(".json")) continue;
        const full = await path.join(dir, entry.name);
        out.push({ name: entry.name, contents: await fs.readTextFile(full) });
      }
      return out;
    },
  };
}

export async function exportTheme(theme: Theme): Promise<string> {
  if (!isTauri()) throw new Error("not running under Tauri");
  const { fs, path } = await tauri();
  const dir = await themesDir();
  await fs.mkdir(dir, { recursive: true });
  const file = await path.join(dir, `${theme.id}.json`);
  await fs.writeTextFile(file, JSON.stringify(theme, null, 2));
  return file;
}
