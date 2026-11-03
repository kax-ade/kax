#!/usr/bin/env node
/**
 * Regenerate every app icon from `src-tauri/app-icon.svg` (Cadre's engraved Gear Zero gear in slate
 * on white; see docs/branding/cadre-logo.md for the design provenance).
 *
 * - `src-tauri/icons/`: the Windows `.ico` and Store logos, the Linux PNGs, and the iOS and Android
 *   sets, all written by `tauri icon` from the SVG. The Windows ICO places the light-theme mark
 *   on a compact white tile with transparent margins, matching Gear Zero.
 * - `public/favicon.png`: the page icon for the webview and browser mode.
 * - `src-tauri/icons/icon.icns`: on macOS only, redrawn on Apple's icon grid by
 *   `make-macos-icon.mjs` (#974). Anywhere else the committed `.icns` is left untouched, because
 *   `tauri icon`'s own full-bleed `.icns` is the #974 bug.
 *
 * `src/scripts/macos-icon.test.ts` fails if any of these stops being the white-and-slate Cadre art,
 * or if the `.icns` loses the grid.
 *
 * Usage (from packages/client): pnpm icons   (or: node scripts/make-icons.mjs)
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    // Keep Gear Zero's white tile treatment, enlarged to fill a Windows taskbar slot.
    const windowsMaster = join(work, "windows.svg");
    const background = '<rect width="1024" height="1024" fill="#FFFFFF"/>';
    const artwork = readFileSync(MASTER, "utf8");
    if (artwork.split(background).length !== 2) throw new Error("expected one master background");
    writeFileSync(windowsMaster,
      '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">' +
      '<defs><clipPath id="windows-tile"><rect x="40" y="40" width="944" height="944" rx="212"/></clipPath></defs>' +
      '<g clip-path="url(#windows-tile)"><rect x="40" y="40" width="944" height="944" fill="#FFFFFF"/>' +
      '<g transform="translate(68.32 68.32) scale(0.8665625)">' +
      artwork.replace(background, "") + '</g></g></svg>');
    const windows = join(work, "windows");
    tauriIcon(["-o", windows], windowsMaster);
    copyFileSync(join(windows, "icon.ico"), join(tauri, "icons", "icon.ico"));
    console.log("wrote src-tauri/icons (Windows white tile with transparent margins; all but icon.icns)");

    const android = join(packageDir, "android", "app", "src", "main", "res");
    for (const density of ["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]) {
      cpSync(join(all, "android", `mipmap-${density}`), join(android, `mipmap-${density}`), { recursive: true });
    }
    copyFileSync(
      join(all, "ios", "AppIcon-512@2x.png"),
      join(packageDir, "ios", "App", "App", "Assets.xcassets", "AppIcon.appiconset", "AppIcon-512@2x.png"),
    );
    console.log("wrote Capacitor Android and iOS app icons");

    const favicon = join(work, "favicon");
    tauriIcon(["--png", "32", "-o", favicon]);
    copyFileSync(join(favicon, "32x32.png"), join(packageDir, "public", "favicon.png"));
    console.log("wrote public/favicon.png");

    for (const [name, size] of [["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
      tauriIcon(["--png", String(size), "-o", favicon]);
      copyFileSync(join(favicon, `${size}x${size}.png`), join(packageDir, "public", "icons", name));
    }
    // Maskable icons must keep the artwork inside the central 80% safe circle.
    const maskable = join(work, "maskable.svg");
    writeFileSync(maskable,
      '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">' +
      '<rect width="1024" height="1024" fill="#FFFFFF"/>' +
      '<g transform="translate(204.8 204.8) scale(0.6)">' +
      readFileSync(MASTER, "utf8") + '</g></svg>');
    tauriIcon(["--png", "512", "-o", favicon], maskable);
    copyFileSync(join(favicon, "512x512.png"), join(packageDir, "public", "icons", "icon-maskable-512.png"));
    console.log("wrote public/icons (browser install icons)");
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
