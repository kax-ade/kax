import type { ThemeFileReader } from "./load.js";
import type { Theme } from "./schema.js";
import { THEMES_PREFIX, type ConfigStore } from "../store/configStore.js";

export type { ThemeFileReader } from "./load.js";

/**
 * User themes as **config documents**, not as files the page opens itself.
 *
 * This module used to reach `$APPCONFIG/themes` through `tauri-plugin-fs`: `mkdir`, `readDir`,
 * `readTextFile`, `writeTextFile`, against paths it built with `path.join`. That needed
 * `fs:allow-mkdir`, `fs:allow-read-dir`, `fs:allow-read-text-file`, `fs:allow-write-text-file` and
 * an `fs:scope` over the tree - which is arbitrary read and write of anything the page could name
 * inside it. All five are **gone**, and so is the plugin: themes are documents under
 * `~/.cadre/gui/themes/` now, named rather than pathed, and the Rust side decides where a name
 * lands.
 *
 * Two things follow from the move beyond the permissions. Themes are on the machine instead of in a
 * webview profile, so they survive the things that used to lose them; and `$APPCONFIG` stops being a
 * third config root beside `~/.cadre` and `localStorage`.
 *
 * `isTauri` is kept because it is what the `Platform` branches on, but nothing here tests it any
 * more: the store passed in already falls back to `localStorage` when there is no IPC bridge, which
 * is what makes the scenario harness and jsdom work.
 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * The document name one theme lives under.
 *
 * A theme's `id` is the name, so re-exporting an edited theme replaces it rather than accumulating
 * copies. An id the config store refuses (a `/`, a leading dot, a reserved device name) is rejected
 * by the write rather than sanitised here: two sanitisers, one in each language, is how a name comes
 * to mean two different files.
 */
function documentFor(themeId: string): string {
  return `${THEMES_PREFIX}/${themeId}`;
}

export function themeReaderFor(config: ConfigStore): ThemeFileReader {
  return {
    async listJsonFiles() {
      const documents = await config.list(THEMES_PREFIX);
      // `.json` back on the name, because `ThemeFileReader`'s contract is *file* names and
      // `load.ts` uses them for diagnostics. The document name is `themes/<id>`, so the last
      // segment is the theme's own name.
      return documents.map(({ name, contents }) => ({
        name: `${name.slice(THEMES_PREFIX.length + 1)}.json`,
        contents,
      }));
    },
  };
}

export async function exportThemeTo(config: ConfigStore, theme: Theme): Promise<string> {
  const name = documentFor(theme.id);
  await config.write(name, JSON.stringify(theme, null, 2));
  // The document name rather than a filesystem path: the caller only reports it, and handing a page
  // an absolute path would give back exactly the thing this move took away.
  return name;
}

export async function removeThemeFrom(config: ConfigStore, themeId: string): Promise<void> {
  await config.remove(documentFor(themeId));
}
