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
 */
const BUDGET = {
  totalMiB: 15.5,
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
