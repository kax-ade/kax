#!/usr/bin/env node
/**
 * The whole of packaging's payload half, now that the engine packer it used to sit beside is gone:
 * build `crates/`'s `cadre` binary and put it where Tauri's `bundle.externalBin` expects a sidecar.
 *
 *   src-tauri/
 *     binaries/
 *       cadre-x86_64-pc-windows-msvc.exe   # what `externalBin: ["binaries/cadre"]` demands
 *
 * Tauri requires the `-$TARGET_TRIPLE` suffix on disk and strips it again when it installs, so the
 * binary lands beside the app executable as plain `cadre[.exe]` — exactly where `resolve_native_cli`
 * in `src-tauri/src/paths.rs` looks first. The two halves of that contract are cross-checked by
 * `paths.rs`'s `external_bin_*` tests; this script is only the copy.
 *
 * The destination is **read out of `tauri.conf.json`** rather than repeated here, for the same
 * reason `src-tauri/build.rs` reads `bundle.resources`: one place decides where the sidecar goes,
 * and a rename there cannot leave this script writing to a directory nobody bundles.
 *
 * Usage:
 *   node scripts/pack-sidecar.mjs                 # cargo build --release, then copy
 *   node scripts/pack-sidecar.mjs --debug         # the fast local build, for checking the wiring
 *   node scripts/pack-sidecar.mjs --no-build      # copy whatever cargo already produced
 *   node scripts/pack-sidecar.mjs --target <triple>
 *
 * `--debug` and `--no-build` are for **checking the wiring**, not for packaging, and there is
 * nothing downstream that can tell the difference: every profile writes to the same destination and
 * `build.rs` can only see that the file is non-empty. Packaging is safe because it never passes
 * either — `beforeBuildCommand` runs the bare script, which rebuilds in release and overwrites. Hand
 * a debug or stale binary to a hand-driven `cargo tauri bundle` and it will be shipped.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPnpmSync } from "./pnpm-command.mjs";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TAURI_DIR = join(PACKAGE_DIR, "src-tauri");
const REPO_ROOT = resolve(PACKAGE_DIR, "..", "..");
const CRATES_MANIFEST = join(REPO_ROOT, "crates", "Cargo.toml");

/** The cargo package that owns the `cadre` binary (`[[bin]] name = "cadre"`). */
const CLI_PACKAGE = "cadre-cli";

const args = process.argv.slice(2);
function flagValue(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

const profile = args.includes("--debug") ? "debug" : "release";
const build = !args.includes("--no-build");

/**
 * The triple Tauri will look for. `TAURI_ENV_TARGET_TRIPLE` is what a `tauri build --target …` puts
 * in the environment of `beforeBuildCommand`; the host triple is the answer for every ordinary
 * build. Read from `rustc` rather than assembled from `process.platform`/`process.arch`, because
 * the string has to match cargo's `TARGET` byte for byte — `x86_64-pc-windows-msvc`, not a guess at
 * which ABI this toolchain uses.
 */
function hostTriple() {
  const probe = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  if (probe.status !== 0) {
    throw new Error(`could not run rustc to determine the host target triple: ${probe.stderr ?? probe.error}`);
  }
  const match = /^host:\s*(\S+)$/m.exec(probe.stdout);
  if (match === null) throw new Error(`rustc -vV printed no host line:\n${probe.stdout}`);
  return match[1];
}

function targetTriple(host) {
  const explicit = flagValue("--target") ?? process.env.TAURI_ENV_TARGET_TRIPLE;
  return explicit === undefined || explicit === "" ? host : explicit;
}

/**
 * The one `bundle.externalBin` entry naming the CLI, as a path relative to `src-tauri`. Throwing
 * here is the drift being caught: no entry means `tauri build` bundles no CLI and the installed app
 * has nothing to run.
 */
async function sidecarStem() {
  const config = JSON.parse(await readFile(join(TAURI_DIR, "tauri.conf.json"), "utf8"));
  const declared = config.bundle?.externalBin;
  if (!Array.isArray(declared) || declared.length === 0) {
    throw new Error(
      "src-tauri/tauri.conf.json declares no `bundle.externalBin`, so an installer would ship no "
        + "`cadre` binary at all. Expected an entry like \"binaries/cadre\".",
    );
  }
  const named = declared.filter((entry) => entry.split(/[\\/]/).pop() === "cadre");
  if (named.length !== 1) {
    throw new Error(
      `expected exactly one \`bundle.externalBin\` entry named \`cadre\`, found ${JSON.stringify(declared)}`,
    );
  }
  return named[0];
}

function cargoBuild(triple, cross) {
  const argv = ["build", "--manifest-path", CRATES_MANIFEST, "-p", CLI_PACKAGE];
  if (profile === "release") argv.push("--release");
  if (cross) argv.push("--target", triple);
  process.stdout.write(`cargo ${argv.join(" ")}\n`);
  const run = spawnSync("cargo", argv, { stdio: "inherit" });
  if (run.error !== undefined) throw run.error;
  if (run.status !== 0) throw new Error(`cargo build exited ${run.status}`);
}

/**
 * Cargo's target directory, asked of cargo rather than assumed to be `crates/target`.
 *
 * `CARGO_TARGET_DIR` and `[build] target-dir` in a `.cargo/config.toml` both move it, and on a
 * machine where either is set the arithmetic below would look in a directory cargo never writes —
 * reporting "no native CLI" after a build that succeeded, or worse, finding a stale artifact there
 * and shipping it. `cargo metadata --no-deps` resolves both and costs no compilation.
 *
 * The fallback is the layout `paths.rs`'s dev walk also assumes, so when metadata cannot be read the
 * two halves of the port at least agree with each other.
 */
function targetDirectory() {
  const probe = spawnSync(
    "cargo",
    ["metadata", "--manifest-path", CRATES_MANIFEST, "--format-version", "1", "--no-deps"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (probe.status === 0) {
    const directory = JSON.parse(probe.stdout).target_directory;
    if (typeof directory === "string" && directory !== "") return directory;
  }
  process.stdout.write(
    `note: \`cargo metadata\` did not report a target directory; assuming crates/target\n`,
  );
  return join(REPO_ROOT, "crates", "target");
}

/**
 * Where cargo left the binary. `--target` moves the output under a per-triple directory, so a
 * host build is read from `target/<profile>` and a cross build from `target/<triple>/<profile>`.
 */
function builtBinary(triple, cross) {
  const suffix = triple.includes("windows") ? ".exe" : "";
  const root = targetDirectory();
  return join(cross ? join(root, triple, profile) : join(root, profile), `cadre${suffix}`);
}

const host = hostTriple();
const triple = targetTriple(host);
// Whether the binary has to be built *for* a triple rather than *on* it. Derived from the triples
// rather than from the flag, so a `tauri build --target …` that only sets the environment still
// gets a binary for that target instead of a host build wearing the target's name.
const cross = triple !== host;
const stem = await sidecarStem();
if (build) cargoBuild(triple, cross);

const source = builtBinary(triple, cross);
if (!existsSync(source)) {
  const rebuild = [
    `cargo build -p ${CLI_PACKAGE}`,
    profile === "release" ? " --release" : "",
    // Without this a reader following the advice builds for the host and lands somewhere else
    // again, and the error repeats unchanged.
    cross ? ` --target ${triple}` : "",
  ].join("");
  throw new Error(
    `no native CLI at ${source}. Run \`${rebuild}\` in ${dirname(CRATES_MANIFEST)} first, or drop \`--no-build\`.`,
  );
}

const suffix = triple.includes("windows") ? ".exe" : "";
const target = join(TAURI_DIR, `${stem}-${triple}${suffix}`);
await mkdir(dirname(target), { recursive: true });
await copyFile(source, target);
const { size } = await stat(target);
process.stdout.write(
  `sidecar packaged: cadre (${profile}, ${triple}, ${(size / 1024 / 1024).toFixed(1)} MiB)\n`
    + `  from ${source}\n`
    + `  to   ${target}\n`,
);

// ---------------------------------------------------------------------------------------------
// The Asset Studio plugin: its versioned package deployed with a real `node_modules`, and the Node
// runtime that runs it. Both are declared in `tauri.conf.json` (`bundle.resources` and a second
// `externalBin`), and the app hands their installed locations to the daemon as `CADRE_PLUGIN_ROOT`
// and `CADRE_PLUGIN_NODE`. The daemon never runs a checkout's copy from an installed app.
// ---------------------------------------------------------------------------------------------

const PLUGIN_BUNDLE_DIR = join(TAURI_DIR, "plugin-bundles", "asset-studio");
const NODE_MIN_MAJOR = 22;

/** pnpm's `supportedArchitectures` vocabulary for a target triple, so `sharp` resolves for it. */
function pnpmArchitecture(tripleName) {
  const os = tripleName.includes("windows") ? "win32" : tripleName.includes("darwin") ? "darwin" : "linux";
  const cpu = tripleName.startsWith("aarch64") ? "arm64" : "x64";
  return { os, cpu, sharp: `sharp-${os}-${cpu}` };
}

/**
 * Install the plugin package into its own directory: `manifest.json`, `service.mjs`, the versioned
 * upstream tarball and a hoisted `node_modules` (no symlinks — Tauri's resource bundler does not
 * preserve them). A standalone install rather than `pnpm deploy`: deploy records its `--prod` and
 * linker settings in the workspace's own `node_modules`, and every later `pnpm` command then refuses
 * to run until the tree is reinstalled. For a cross-target build the platform-specific `sharp`
 * binary is resolved for the *target*, and its absence fails the build rather than shipping the host's.
 */
async function packPlugin(tripleName) {
  const arch = pnpmArchitecture(tripleName);
  const source = join(REPO_ROOT, "plugins", "asset-studio");
  await rm(PLUGIN_BUNDLE_DIR, { recursive: true, force: true });
  await mkdir(join(PLUGIN_BUNDLE_DIR, "vendor"), { recursive: true });
  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  // Only what the service needs. `react` is the browser half's peer, and the upstream package's own
  // peers are the DSH host it came from, which this bundle deliberately does not have.
  const installable = { name: manifest.name, version: manifest.version, private: true, type: "module", dependencies: manifest.dependencies };
  await writeFile(join(PLUGIN_BUNDLE_DIR, "package.json"), `${JSON.stringify(installable, null, 2)}\n`);
  for (const file of ["manifest.json", "service.mjs", "storage.mjs"]) await copyFile(join(source, file), join(PLUGIN_BUNDLE_DIR, file));
  for (const tarball of await readdir(join(source, "vendor"))) {
    await copyFile(join(source, "vendor", tarball), join(PLUGIN_BUNDLE_DIR, "vendor", tarball));
  }
  const argv = [
    "install", "--prod", "--ignore-workspace", "--prefer-offline",
    "--config.node-linker=hoisted",
    "--config.auto-install-peers=false",
    "--config.strict-peer-dependencies=false",
    `--config.supportedArchitectures.os=${arch.os}`,
    `--config.supportedArchitectures.cpu=${arch.cpu}`,
  ];
  process.stdout.write(`pnpm ${argv.join(" ")} (in ${PLUGIN_BUNDLE_DIR})\n`);
  const run = spawnPnpmSync(argv, { cwd: PLUGIN_BUNDLE_DIR, stdio: "inherit", env: { ...process.env, CI: "true" } });
  if (run.error !== undefined) throw run.error;
  if (run.status !== 0) throw new Error(`pnpm install exited ${run.status}`);
  // `.bin` holds the only symlinks a hoisted install leaves, and nothing runs them.
  await rm(join(PLUGIN_BUNDLE_DIR, "node_modules", ".bin"), { recursive: true, force: true });
  await rm(join(PLUGIN_BUNDLE_DIR, "pnpm-lock.yaml"), { force: true });
  for (const required of ["service.mjs", "storage.mjs", "manifest.json", join("node_modules", "@img", arch.sharp)]) {
    if (!existsSync(join(PLUGIN_BUNDLE_DIR, required))) {
      throw new Error(`plugin bundle at ${PLUGIN_BUNDLE_DIR} is missing ${required}; it would not run on ${tripleName}`);
    }
  }
  const entries = await readdir(join(PLUGIN_BUNDLE_DIR, "node_modules"));
  process.stdout.write(`plugin packaged: asset-studio (${entries.length} packages, sharp for ${arch.os}-${arch.cpu})\n  to   ${PLUGIN_BUNDLE_DIR}\n`);
}

/** The runtime the plugin bundle is packaged with. Pinned: the installed app runs exactly this. */
const NODE_VERSION = "22.12.0";
const NODE_CACHE_DIR = join(TAURI_DIR, ".node-cache");

/**
 * The Node runtime as a second sidecar, beside `cadre`.
 *
 * Fetched from nodejs.org for the *target* triple rather than copied from the host: the host's
 * `node` may be a package manager's stub (Homebrew's is 50 KiB and loads `libnode.dylib`), may be
 * the wrong major, and never runs on another target. The official archive is self-contained. It is
 * cached under `src-tauri/.node-cache/`, and `CADRE_NODE_BINARY` overrides the whole step for an
 * offline machine or a build that must ship a specific runtime.
 */
async function packNode(tripleName) {
  const windows = tripleName.includes("windows");
  const target = join(TAURI_DIR, `binaries/node-${tripleName}${windows ? ".exe" : ""}`);
  let source = process.env.CADRE_NODE_BINARY;
  if (source === undefined || source === "") {
    const platform = windows ? "win" : tripleName.includes("darwin") ? "darwin" : "linux";
    const cpu = tripleName.startsWith("aarch64") ? "arm64" : "x64";
    const dist = `node-v${NODE_VERSION}-${platform}-${cpu}`;
    const archive = `${dist}.${windows ? "zip" : "tar.gz"}`;
    source = join(NODE_CACHE_DIR, dist, ...(windows ? ["node.exe"] : ["bin", "node"]));
    if (!existsSync(source)) {
      const url = `https://nodejs.org/dist/v${NODE_VERSION}/${archive}`;
      process.stdout.write(`fetching ${url}\n`);
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
      await mkdir(NODE_CACHE_DIR, { recursive: true });
      const archivePath = join(NODE_CACHE_DIR, archive);
      await writeFile(archivePath, new Uint8Array(await response.arrayBuffer()));
      // `tar` reads both formats on every platform this builds on (bsdtar on macOS and Windows).
      const untar = spawnSync("tar", ["-xf", archivePath, "-C", NODE_CACHE_DIR], { stdio: "inherit" });
      if (untar.status !== 0) throw new Error(`could not extract ${archivePath}`);
    }
  }
  if (!existsSync(source)) throw new Error(`no Node runtime at ${source}`);
  const info = await stat(source);
  // A runtime is tens of MiB; anything smaller is a launcher stub that would not survive being moved.
  if (info.size < 20 * 1024 * 1024) {
    throw new Error(`${source} is ${info.size} bytes, a stub rather than a self-contained Node runtime`);
  }
  await mkdir(dirname(target), { recursive: true });
  // The archive's binary is read-only; a stale read-only copy would refuse to be overwritten.
  await rm(target, { force: true });
  await copyFile(source, target);
  process.stdout.write(`node runtime packaged: ${(info.size / 1024 / 1024).toFixed(1)} MiB\n  from ${source}\n  to   ${target}\n`);
}

await packPlugin(triple);
await packNode(triple);
