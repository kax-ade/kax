import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const output = process.argv[2];
if (!output || process.argv.length !== 3) {
  console.error("Usage: node packages/client/scripts/make-cadre-mechanism-study.mjs <output-directory>");
  process.exit(1);
}

const master = readFileSync(new URL("../src-tauri/app-icon.svg", import.meta.url), "utf8");
const gear = master.match(/<clipPath id="cadre-gear-boundary">\s*<path d="([^"]+)"/)?.[1];
if (!gear) throw new Error("The packaging master is missing the Gear Zero path");

const teeth = 24;
const outer = 215;
const points = [];
for (let tooth = 0; tooth < teeth; tooth++) {
  for (const [offset, radius] of [[-0.48, 175], [-0.26, 152], [0.26, 152], [0.48, 175]]) {
    const angle = (2 * tooth + offset) * Math.PI / teeth;
    points.push(`${(radius * Math.cos(angle)).toFixed(2)} ${(radius * Math.sin(angle)).toFixed(2)}`);
  }
}
const ring = `M${outer} 0A${outer} ${outer} 0 1 0 -${outer} 0A${outer} ${outer} 0 1 0 ${outer} 0Z M${points.join("L")}Z`;
const animation = (animated, to, duration) => animated
  ? `<animateTransform attributeName="transform" type="rotate" from="0" to="${to}" dur="${duration}s" repeatCount="indefinite"/>`
  : "";

function study(animated) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
<defs><path id="gear" d="${gear}"/><path id="ring" fill-rule="evenodd" d="${ring}"/></defs>
<rect width="1024" height="1024" fill="#FFFFFF"/>
<g fill="#131D20" fill-rule="evenodd">
<g transform="translate(560 512)"><g>${animation(animated, 360, "67.043")}<use href="#ring"/></g></g>
<g transform="translate(430 512) scale(1.15)"><g>${animation(animated, 360, "36")}<use href="#gear" stroke="#FFFFFF" stroke-width="2.5" paint-order="stroke"/></g></g>
<g transform="translate(610 512) scale(.55)"><g>${animation(animated, -360, "17.217")}<use href="#gear" stroke="#FFFFFF" stroke-width="2.5" paint-order="stroke"/></g></g>
</g></svg>\n`;
}

mkdirSync(output, { recursive: true });
writeFileSync(join(output, "cadre-mechanism-study.svg"), study(false), { flag: "wx" });
writeFileSync(join(output, "cadre-mechanism-study-animated.svg"), study(true), { flag: "wx" });
