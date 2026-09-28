#!/usr/bin/env node
/**
 * Regenerate every app icon from the one master, `src-tauri/app-icon.svg` (the Gear mark in brand
 * blue on white; see the comment in that file for where its geometry comes from).
 *
 * - `src-tauri/icons/`: the Windows `.ico` and Store logos, the Linux PNGs, and the iOS and Android
 *   sets, all written by `tauri icon` from the SVG. They are full-bleed, which those platforms want.
 * - `public/favicon.png`: the page icon for the webview and browser mode.
 * - `src-tauri/icons/icon.icns`: on macOS only, redrawn on Apple's icon grid by
 *   `make-macos-icon.mjs` (#974). Anywhere else the committed `.icns` is left untouched, because
 *   `tauri icon`'s own full-bleed `.icns` is the #974 bug.
 *
 * `src/scripts/macos-icon.test.ts` fails if any of these stops being the white-and-blue Gear art,
 * or if the `.icns` loses the grid.
 *
 * Usage (from packages/client): pnpm icons   (or: node scripts/make-icons.mjs)
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, "..");
const tauri = join(packageDir, "src-tauri");
export const MASTER = join(tauri, "app-icon.svg");

/**
 * Run `tauri icon <master> ...args`, failing loudly. The CLI's JavaScript entry is run with this
 * very Node, so neither pnpm nor a shell has to be found (see `pnpm-command.mjs` for why that is
 * not a given on Windows).
 */
export function tauriIcon(args, master = MASTER) {
  const cli = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");
  const result = spawnSync(process.execPath, [cli, "icon", master, ...args], {
    cwd: packageDir,
    stdio: ["ignore", "ignore", "inherit"],
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`tauri icon exited with ${result.status}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const work = mkdtempSync(join(tmpdir(), "cadre-icons-"));
  try {
    const all = join(work, "icons");
    tauriIcon(["-o", all]);
    cpSync(all, join(tauri, "icons"), {
      recursive: true,
      filter: (src) => !src.endsWith(".icns"),
    });
    console.log("wrote src-tauri/icons (all but icon.icns)");

    const favicon = join(work, "favicon");
    tauriIcon(["--png", "32", "-o", favicon]);
    copyFileSync(join(favicon, "32x32.png"), join(packageDir, "public", "favicon.png"));
    console.log("wrote public/favicon.png");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  if (process.platform === "darwin") {
    const result = spawnSync(process.execPath, [join(here, "make-macos-icon.mjs")], { stdio: "inherit" });
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  } else {
    console.log("left src-tauri/icons/icon.icns as committed: regenerate it on macOS");
  }
}
