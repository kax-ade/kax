#!/usr/bin/env node
/**
 * Build Cadre's vector mechanism mark. The static SVG is the packaging master; the animated
 * sibling is kept separate so rasterisation never depends on SMIL animation state.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, "..");
const tauriDir = join(packageDir, "src-tauri");
const master = join(tauriDir, "app-icon.svg");
const animated = join(tauriDir, "app-icon-animated.svg");

const source = readFileSync(master, "utf8");
const mainMatch = source.match(/<path id="cadre-main-gear" d="([^"]+)"/)
  ?? source.match(/<clipPath id="cadre-gear-boundary">\s*<path d="([^"]+)"/);
if (!mainMatch) throw new Error("could not find Gear Zero main gear path");
const mainGear = mainMatch[1];

function ringPath(teeth, outer, base, tip) {
  const points = [];
  for (let tooth = 0; tooth < teeth; tooth++) {
    const center = tooth * (Math.PI * 2) / teeth;
    for (const [offset, radius] of [[-0.48, base], [-0.26, tip], [0.26, tip], [0.48, base]]) {
      const angle = center + offset * Math.PI / teeth;
      points.push(`${(radius * Math.cos(angle)).toFixed(1)} ${(radius * Math.sin(angle)).toFixed(1)}`);
    }
  }
  return `M${outer} 0A${outer} ${outer} 0 1 0-${outer} 0A${outer} ${outer} 0 1 0${outer} 0Z M${points.join("L")}Z`;
}
const internalRing = ringPath(28, 160, 128, 115);

const header = '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">';
const defs = `<defs><path id="cadre-main-gear" d="${mainGear}"/><path id="cadre-internal-ring" fill-rule="evenodd" d="${internalRing}"/></defs>`;
const background = '<rect width="1024" height="1024" fill="#FFFFFF"/>';
const ring = '<g transform="translate(595 585) scale(1.5)"><use href="#cadre-internal-ring" fill="#131D20"/></g>';
const companion = '<g transform="translate(265 505) scale(.95)"><use href="#cadre-main-gear" fill="#131D20" fill-rule="evenodd" stroke="#FFFFFF" stroke-width="2.5" paint-order="stroke"/></g>';
const main = '<g transform="translate(520 512) scale(1.65)"><use href="#cadre-main-gear" fill="#131D20" fill-rule="evenodd" stroke="#FFFFFF" stroke-width="2.5" paint-order="stroke"/></g>';
const staticSvg = `${header}${defs}${background}<g transform="translate(512 512) scale(1.15) translate(-512 -512)">${ring}${companion}${main}</g></svg>\n`;

// Keep the animated teeth meshed: equal-size copies use the inverse scale ratio, while the
// internal ring turns with the main gear using the outer-radius ratio.
const externalPeriod = (36 * 0.95 / 1.65).toFixed(3);
const internalPeriod = (36 * (160 * 1.5) / (99 * 1.65)).toFixed(3);
const animatedSvg = `${header}${defs}${background}
<g transform="translate(512 512) scale(1.15) translate(-512 -512)"><g transform="translate(595 585) scale(1.5)"><g><animateTransform attributeName="transform" type="rotate" from="0" to="154.286" dur="${internalPeriod}s" repeatCount="indefinite"/><use href="#cadre-internal-ring" fill="#131D20"/></g></g>
<g transform="translate(265 505) scale(.95)"><g><animateTransform attributeName="transform" type="rotate" from="0" to="-360" dur="${externalPeriod}s" repeatCount="indefinite"/><use href="#cadre-main-gear" fill="#131D20" fill-rule="evenodd" stroke="#FFFFFF" stroke-width="2.5" paint-order="stroke"/></g></g>
<g transform="translate(520 512) scale(1.65)"><g><animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="36s" repeatCount="indefinite"/><use href="#cadre-main-gear" fill="#131D20" fill-rule="evenodd" stroke="#FFFFFF" stroke-width="2.5" paint-order="stroke"/></g></g></g>
</svg>\n`;

writeFileSync(master, staticSvg);
writeFileSync(animated, animatedSvg);
console.log(`wrote ${master}`);
console.log(`wrote ${animated}`);
