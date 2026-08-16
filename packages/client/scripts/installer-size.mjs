#!/usr/bin/env node
/**
 * What the packaged application actually weighs, broken down by the parts that can move
 * independently.
 *
 * The distribution spec (2026-08-08, §4) built its whole comparison out of component measurements
 * and then said so in as many words: *"Never measured: a packaged Tauri installer. Every number
 * above is a component, not an artifact."* This script is how that stops being true more than once.
 * Run after `tauri build`, it prints the artifact sizes and the breakdown; run in CI on every push
 * to `main`, it puts them in the job summary, so the day the installer doubles there is a commit to
 * point at rather than an argument.
 *
 * **It reports and does not gate, deliberately.** A ceiling belongs where it fires *before* a merge,
 * and the installer is built on `main` and on tags rather than on pull requests (see
 * `.github/workflows/installer.yml` for why). A budget there would fail after the fact, on a branch
 * that is supposed to stay green. The half that does move on ordinary feature work - the web bundle -
 * already has a real ceiling in `scripts/bundle-budget.mjs`, checked on every PR.
 *
 * Usage:
 *   node scripts/installer-size.mjs             # human-readable
 *   node scripts/installer-size.mjs --markdown  # a table for a CI job summary or a PR body
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLIENT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO = resolve(CLIENT, "..", "..");
const RELEASE = join(CLIENT, "src-tauri", "target", "release");
const CONF = JSON.parse(readFileSync(join(CLIENT, "src-tauri", "tauri.conf.json"), "utf8"));

const MIB = 1024 * 1024;
const mib = (bytes) => (bytes / MIB).toFixed(2);

/** Total bytes under a path, or `null` when it is not there. Directories are walked. */
function bytes(path) {
  if (!existsSync(path)) return null;
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = bytes(join(path, entry.name));
    if (child !== null) total += child;
  }
  return total;
}

/** The one file in a bundle directory, whatever the version in its name turned out to be. */
function bundled(kind, extension) {
  const dir = join(RELEASE, "bundle", kind);
  if (!existsSync(dir)) return null;
  const file = readdirSync(dir).find((name) => name.endsWith(extension));
  return file ? join(dir, file) : null;
}

/**
 * Where the NSIS installer puts the app by default (`currentUser`), so an installed footprint can be
 * reported without being told. `CADRE_PACKAGED_APP_DIR` overrides it.
 */
function installedDir() {
  if (process.env.CADRE_PACKAGED_APP_DIR) return process.env.CADRE_PACKAGED_APP_DIR;
  const local = process.env.LOCALAPPDATA;
  return local ? join(local, CONF.productName) : null;
}

const installers = [
  ["MSI installer", bundled("msi", ".msi")],
  ["NSIS setup .exe", bundled("nsis", ".exe")],
  [".deb", bundled("deb", ".deb")],
  ["AppImage", bundled("appimage", ".AppImage")],
  [".dmg", bundled("dmg", ".dmg")],
];
const installed = installedDir();
const isInstalled = installed !== null && existsSync(installed);

/**
 * Read a component of the install from the installed tree when there is one, and from the build
 * outputs otherwise.
 *
 * The two disagree the moment someone rebuilds without reinstalling, and mixing them silently is
 * how a breakdown ends up reporting one version's total against another version's parts. When an
 * install is present it is the single source for every line under "installed total"; when it is not,
 * the build outputs stand in and the header says so.
 */
const part = (installedRelative, builtAbsolute) =>
  isInstalled ? bytes(join(installed, installedRelative)) : bytes(builtAbsolute);

const engineBuilt = join(REPO, "packages", "cli", "dist-engine");
const binaryName = `${CONF.mainBinaryName ?? "cadre-desktop"}.exe`;

/**
 * The native CLI (`bundle.externalBin`), which installs beside the app binary with its target-triple
 * suffix stripped — and which `tauri-build` also drops into `target/release` under that same name,
 * so the not-installed fallback has something real to measure.
 *
 * It is the largest single component after the app itself, and it is what the app now *runs*, so it
 * gets its own line: an unlabelled jump in "installed total" is precisely what this script exists to
 * prevent.
 *
 * Found by name rather than taken as `externalBin[0]`: a second sidecar added ahead of it would
 * otherwise be measured and labelled as the CLI.
 */
const sidecarName = `${(CONF.bundle?.externalBin ?? [])
  .map((entry) => basename(entry))
  .find((name) => name === "cadre") ?? "cadre"}.exe`;

const rows = [
  ...installers.map(([label, path]) => [label, path === null ? null : bytes(path)]),
  ["--"],
  [isInstalled ? "installed total" : "installed total (not installed; parts are build outputs)", isInstalled ? bytes(installed) : null],
  ["  app binary (Rust + embedded web assets)", part(binaryName, join(RELEASE, binaryName))],
  ["  native CLI sidecar (bundle.externalBin)", part(sidecarName, join(RELEASE, sidecarName))],
  ["  engine payload (bundle.resources)", part("engine", engineBuilt)],
  ["    engine bundle cadre.js", part(join("engine", "cadre.js"), join(engineBuilt, "cadre.js"))],
  ["    engine source map", part(join("engine", "cadre.js.map"), join(engineBuilt, "cadre.js.map"))],
  [
    "    node-datachannel",
    part(join("engine", "node_modules", "node-datachannel"), join(engineBuilt, "node_modules", "node-datachannel")),
  ],
  [
    "    node-pty",
    part(join("engine", "node_modules", "node-pty"), join(engineBuilt, "node_modules", "node-pty")),
  ],
  ["--"],
  ["web assets on disk, before embedding", bytes(join(CLIENT, "dist"))],
];

// An installer, specifically. A run that produced only `dist/` has nothing to say about packaging,
// and exiting 0 on it would let a CI measure step pass on a build that never bundled anything.
if (!installers.some(([, path]) => path !== null)) {
  console.error(
    "no installer found under src-tauri/target/release/bundle: run " +
      "`pnpm --filter @cadre/client tauri build` first",
  );
  process.exit(1);
}

if (process.argv.includes("--markdown")) {
  console.log(`| part | bytes | MiB |`);
  console.log(`|---|---:|---:|`);
  for (const [label, value] of rows) {
    if (label === "--") continue;
    if (value === null || value === undefined) continue;
    console.log(`| ${label.replace(/^ +/, (run) => "&nbsp;".repeat(run.length))} | ${value.toLocaleString("en-US")} | ${mib(value)} |`);
  }
} else {
  for (const [label, value] of rows) {
    if (label === "--") {
      console.log("");
      continue;
    }
    if (value === null || value === undefined) continue;
    console.log(`${label.padEnd(44)} ${String(value).padStart(12)} B  ${mib(value).padStart(7)} MiB`);
  }
}
