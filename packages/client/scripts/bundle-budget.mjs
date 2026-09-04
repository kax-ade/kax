#!/usr/bin/env node
/**
 * Fail when the built client grows past its budget.
 *
 * There was no budget in this repo, which is how adopting the VS Code workbench tripled the bundle
 * without anything noticing — the design doc asked for the delta to be recorded and it simply was
 * not. A one-off measurement tells you where you are; only a ceiling tells you when you have moved.
 *
 * Deliberately coarse. It guards the total and the largest single chunk, not per-file sizes, because
 * vite's chunk names and splitting change for reasons that are nobody's problem. Raising the budget
 * is a normal thing to do when a feature genuinely costs more — the point is that raising it is a
 * visible edit with a reason attached, rather than a number nobody was watching.
 *
 * Usage:
 *   node scripts/bundle-budget.mjs            # check dist/ against BUDGET
 *   node scripts/bundle-budget.mjs --report   # print the breakdown and exit 0
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const MIB = 1024 * 1024;

/**
 * Measured 13.53 MiB on c382abe, of which ~9.65 MiB is the VS Code graph. Headroom is deliberately
 * modest: enough that ordinary feature work does not trip it, small enough that another dependency
 * of Monaco's size cannot land unnoticed.
 *
 * ## Raised to 16.0 for markdown parity (spec 2026-08-10, §6-§9)
 *
 * Measured on the same machine and the same command, `15.14 -> 15.69 MiB` (211 -> 236 files). The
 * split, and what each part buys:
 *
 * | part | MiB | note |
 * |---|---|---|
 * | KaTeX JS (`assets/math-*.js`) | 0.270 | its own chunk; fetched only by a document with a `$` |
 * | KaTeX CSS (`assets/math-*.css`) | 0.021 | same chunk boundary, same trigger |
 * | KaTeX fonts (20 x woff2) | 0.248 | woff2 only - see `vite.katex.ts`; woff+ttf would add 0.86 |
 * | fenced-code highlighting | ~0.01 | a deep import into a VS Code graph that was already here |
 *
 * So the whole rise is KaTeX (0.538 of 0.55 MiB), **none of it in the main bundle**: a page that
 * renders no maths downloads none of it. Syntax highlighting is close to free because it reuses
 * the tokenizer, grammars and theme the editor already ships.
 *
 * ## Raised to 16.5 for the terminal view (spec 2026-08-08, §7.1-§7.3)
 *
 * Measured on the same machine and the same command, `15.76 -> 16.10 MiB` (243 -> 246 files). The
 * whole rise is `@xterm/xterm@6.0.0`:
 *
 * | part | MiB | note |
 * |---|---|---|
 * | `assets/xterm-*.js` | 0.318 | its own chunk; fetched only when a terminal tab is opened |
 * | `assets/xtermSink-*.css` | 0.005 | xterm's stylesheet, on the same chunk boundary |
 * | `assets/xtermSink-*.js` | 0.001 | the adapter that reaches it |
 * | app CSS | 0.008 | Tailwind classes for the view switch and the terminal frame |
 *
 * It is a **new dependency and it was not free**, so the alternative was weighed rather than
 * skipped: nothing in the tree renders a terminal (the embedded VS Code graph ships none - the
 * terminal service override is not a dependency, and it would pull the same xterm underneath), and
 * a hand-written VT emulator would have to be right about alternate screen buffers, scroll regions,
 * SGR and wrapping before a user could read the question their agent is waiting on. The design
 * (§7.4) settled the protocol as *bytes rather than a screen model* on the assumption that the
 * client would hand them to "xterm.js's `write()`", so this is the dependency it was written for.
 *
 * Like KaTeX, none of it is on the first-paint path: `TerminalView` reaches the renderer through a
 * dynamic import, so a user who never opens a terminal downloads none of the 0.32 MiB. That does not
 * reduce the total this number guards, which is why the ceiling moved instead.
 *
 * ## Raised to 17.5 for the bundled Asset Studio editor (2026-09-02)
 *
 * Measured after a clean desktop build, `16.10 -> 17.01 MiB`. The plugin document is a separate
 * Rollup entry and therefore stays off the application's first-paint path: its React Flow canvas,
 * editor shell and stylesheet are emitted as `assetStudio-*.js` (0.243 MiB) and
 * `assetStudio-*.css` (0.058 MiB), fetched only after an enabled Asset Studio tab is opened. The
 * remainder is the host bridge, manifest/settings UI and shared protocol surface that CADRE needs
 * to discover and open a plugin safely.
 *
 * ## Raised to 20.0 for the bundled Asset Viewer 3D frame (2026-09-04)
 *
 * Measured after a clean web build, `18.86 -> 19.48 MiB`: the whole delta is
 * `plugin-frames/asset-viewer-3d.html` (0.62 MiB), three.js r185 plus the viewer inlined into one
 * frame document, fetched only when an enabled Asset Viewer 3D tab is opened -- off the first-paint
 * path like the other two frames. The starting figure is itself past the 17.5 set for Asset Studio:
 * the tree had grown 1.3 MiB since that measurement without this number moving, which this section
 * records rather than hides. 20.0 is the new total plus half a MiB of room, no more.
 */
const BUDGET = {
  totalMiB: 20.0,
  largestChunkMiB: 4.0,
};

const DIST = new URL("../dist/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else out.push({ path: path.slice(DIST.length), bytes: statSync(path).size });
  }
  return out;
}

let files;
try {
  files = walk(DIST);
} catch {
  console.error(`bundle-budget: no build found at ${DIST}\nRun \`pnpm --filter @cadre/client build\` first.`);
  process.exit(2);
}

const total = files.reduce((sum, f) => sum + f.bytes, 0);
const largest = files.reduce((max, f) => (f.bytes > max.bytes ? f : max), { path: "(none)", bytes: 0 });
const fmt = (bytes) => `${(bytes / MIB).toFixed(2)} MiB`;

if (process.argv.includes("--report")) {
  console.log(`total ${fmt(total)} across ${files.length} files (budget ${BUDGET.totalMiB} MiB)`);
  for (const f of files.sort((a, b) => b.bytes - a.bytes).slice(0, 10)) {
    console.log(`  ${fmt(f.bytes).padStart(10)}  ${f.path}`);
  }
  process.exit(0);
}

const failures = [];
if (total > BUDGET.totalMiB * MIB) {
  failures.push(`total ${fmt(total)} exceeds the ${BUDGET.totalMiB} MiB budget`);
}
if (largest.bytes > BUDGET.largestChunkMiB * MIB) {
  failures.push(`largest chunk ${largest.path} is ${fmt(largest.bytes)}, over the ${BUDGET.largestChunkMiB} MiB per-chunk budget`);
}

if (failures.length > 0) {
  console.error("bundle-budget: FAIL");
  for (const failure of failures) console.error(`  ${failure}`);
  console.error(
    "\nEither the growth is unintended, or it is a real cost worth paying — in which case raise\n" +
      "BUDGET in packages/client/scripts/bundle-budget.mjs and say why in the commit message.\n" +
      "Run with --report to see what grew.",
  );
  process.exit(1);
}

console.log(`bundle-budget: ok — ${fmt(total)} total, largest chunk ${fmt(largest.bytes)} (${largest.path})`);
