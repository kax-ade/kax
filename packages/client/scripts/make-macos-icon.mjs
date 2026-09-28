#!/usr/bin/env node
/**
 * Regenerate the macOS app icon, `src-tauri/icons/icon.icns`, from `src-tauri/app-icon.svg`.
 *
 * macOS only: it needs `swift`, `sips` and `iconutil`, all of which ship with the Xcode command
 * line tools.
 *
 * `tauri icon` writes every platform's icon from one master, and for macOS that is wrong. The
 * master is full-bleed, which suits Windows and Linux, but a full-bleed `.icns` sits in the Dock
 * visibly larger and square-cornered beside every other app (#974). So this rasterises the master
 * to 1024 px, redraws it onto Apple's icon grid (see `scripts/macos-icon/render.swift`) and
 * overwrites only the `.icns`. Tauri reads the `.icns` on macOS alone, both for the bundle and for
 * the Dock in `tauri dev`, so the `.ico` and PNGs that Windows and Linux use are left as they are.
 * `make-icons.mjs` regenerates those and then runs this.
 *
 * `src/scripts/macos-icon.test.ts` fails if the committed `.icns` loses the grid's margin or
 * stops being the Gear art.
 *
 * Usage (from packages/client): node scripts/make-macos-icon.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tauriIcon } from "./make-icons.mjs";

if (process.platform !== "darwin") {
  console.error("make-macos-icon: needs macOS (swift, sips, iconutil)");
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const tauri = join(here, "..", "src-tauri");
const work = mkdtempSync(join(tmpdir(), "cadre-macos-icon-"));
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "ignore", "inherit"] });

try {
  const raster = join(work, "raster");
  tauriIcon(["--png", "1024", "-o", raster]);
  const master = join(work, "icon-1024.png");
  run("swift", [join(here, "macos-icon", "render.swift"), join(raster, "1024x1024.png"), master]);

  const iconset = join(work, "icon.iconset");
  run("mkdir", [iconset]);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const px = size * scale;
      const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
      run("sips", ["-z", String(px), String(px), master, "--out", join(iconset, name)]);
    }
  }
  run("iconutil", ["-c", "icns", iconset, "-o", join(tauri, "icons", "icon.icns")]);
  console.log("wrote src-tauri/icons/icon.icns");
} finally {
  rmSync(work, { recursive: true, force: true });
}
