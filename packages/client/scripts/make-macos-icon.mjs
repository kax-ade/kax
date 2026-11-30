#!/usr/bin/env node
/** Regenerate the macOS Dock icon on Apple's 824 px grid (#974). */
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MASTER, tauriIcon } from "./make-icons.mjs";

// Same continuous-corner curve and inset as the original macos-icon/render.swift.
function continuousTile() {
  const r = 181;
  const corner = (x, y, sx, sy, horizontal) => {
    const p = (a, b) => horizontal ? [x + sx * a * r, y + sy * b * r] : [x + sx * b * r, y + sy * a * r];
    const point = (a, b) => p(a, b).map((v) => v.toFixed(3)).join(" ");
    return `L${point(1.52866471, 0)}
C${point(1.08849323, 0)} ${point(.86840689, .02136112)} ${point(.66993427, .065496)}
C${point(.37343208, .18999955)} ${point(.18999955, .37343208)} ${point(.065496, .66993427)}
C${point(.02136112, .86840689)} ${point(0, 1.08849323)} ${point(0, 1.52866471)}`;
  };
  return `M${(100 + 1.52866471 * r).toFixed(3)} 100
${corner(924, 100, -1, 1, true)} ${corner(924, 924, -1, -1, false)}
${corner(100, 924, 1, -1, true)} ${corner(100, 100, 1, 1, false)}Z`;
}

const body = continuousTile();
const master = readFileSync(MASTER, "utf8");
// The nested SVG keeps the master's viewBox, defs and full-bleed white background intact.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">
  <defs>
    <clipPath id="dock-tile"><path d="${body}"/></clipPath>
    <filter id="dock-shadow" filterUnits="userSpaceOnUse" x="54" y="54" width="916" height="916">
      <feGaussianBlur stdDeviation="14"/>
    </filter>
  </defs>
  <path d="${body}" transform="translate(0 8)" fill="#000" opacity=".22" filter="url(#dock-shadow)"/>
  <path d="${body}" fill="#fff"/>
  <g clip-path="url(#dock-tile)"><g transform="translate(174.16 174.16) scale(.65984375)">${master}</g></g>
</svg>`;

const work = mkdtempSync(join(tmpdir(), "cadre-macos-icon-"));
try {
  const input = join(work, "dock.svg");
  const output = join(work, "icons");
  writeFileSync(input, svg);
  tauriIcon(["-o", output], input);
  copyFileSync(join(output, "icon.icns"), join(dirname(MASTER), "icons", "icon.icns"));
  console.log("wrote src-tauri/icons/icon.icns");
} finally {
  rmSync(work, { recursive: true, force: true });
}
