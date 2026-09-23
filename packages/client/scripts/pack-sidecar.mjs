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
// The service plugins: each versioned package deployed with a real `node_modules` under its own
// directory in `plugin-bundles/`, declared in `tauri.conf.json` (`bundle.resources`); the app hands
// that directory to the daemon as `CADRE_PLUGIN_ROOT`, and each supervisor joins
// `<plugin id>/service.mjs`. The daemon never runs a checkout's copy from an installed app.
//
// **No Node runtime is packaged.** It used to be a second `externalBin`, ~30 MiB per platform
// fetched from nodejs.org here. The daemon now finds Node on the machine it runs on, or the person
// chooses or downloads one from Settings › Connection (`crates/cadred/src/node_runtime.rs`) --
// which is where the download moved to, digest-checked, for the machine that actually needs it.
// ---------------------------------------------------------------------------------------------

const PLUGIN_BUNDLES_DIR = join(TAURI_DIR, "plugin-bundles");

/**
 * Every plugin with a `service` contribution, and what its bundle has to hold to run. `files` are
 * copied from `plugins/<id>/`; `required` are the paths, relative to the bundle, whose absence
 * means it would not run on the target -- checked after the install rather than trusted to it.
 */
const SERVICE_PLUGINS = [
  {
    id: "gear-zero-sync",
    files: ["manifest.json", "service.mjs"],
    required: () => [join("node_modules", "playwright-core", "package.json"), join("node_modules", "pngjs", "package.json")],
    describe: () => "Playwright screenshot worker (uses installed Chrome)",
  },
  {
    id: "gear-zero-help",
    files: ["manifest.json", "service.mjs"],
    required: () => [join("node_modules", "playwright-core", "package.json"), join("node_modules", "pngjs", "package.json")],
    describe: () => "Playwright screenshot worker (uses installed Chrome)",
  },
  {
    id: "asset-studio",
    files: ["manifest.json", "service.mjs", "storage.mjs", "workspace.mjs", "images.mjs", "pixel/ase-codec.js", "pixel/editor.js", "pixel/LICENSE"],
    // `sharp` is native and per-platform: the *target's* binary, or the build fails.
    required: (arch) => [join("node_modules", "@img", arch.sharp), join("node_modules", "saxes", "saxes.js")],
    describe: (arch) => `sharp for ${arch.os}-${arch.cpu}`,
  },
  {
    id: "ui-studio",
    files: ["manifest.json", "service.mjs"],
    // Pure JS (`pngjs`), plus the GDScript worker the service launches inside Godot.
    required: () => [join("node_modules", "ui-studio", "godot", "worker.gd"), join("node_modules", "ui-studio", "godot", "capture.gd"), join("node_modules", "pngjs", "package.json")],
    describe: () => "pngjs and the Godot worker",
  },
];

/** pnpm's `supportedArchitectures` vocabulary for a target triple, so `sharp` resolves for it. */
function pnpmArchitecture(tripleName) {
  const os = tripleName.includes("windows") ? "win32" : tripleName.includes("darwin") ? "darwin" : "linux";
  const cpu = tripleName.startsWith("aarch64") ? "arm64" : "x64";
  return { os, cpu, sharp: `sharp-${os}-${cpu}` };
}

/**
 * Install one plugin package into its own directory: its manifest and service files, the versioned
 * upstream tarball and a hoisted `node_modules` (no symlinks -- Tauri's resource bundler does not
 * preserve them). A standalone install rather than `pnpm deploy`: deploy records its `--prod` and
 * linker settings in the workspace's own `node_modules`, and every later `pnpm` command then refuses
 * to run until the tree is reinstalled. For a cross-target build a platform-specific binary is
 * resolved for the *target*, and its absence fails the build rather than shipping the host's.
 */
async function packPlugin(plugin, tripleName) {
  const arch = pnpmArchitecture(tripleName);
  const source = join(REPO_ROOT, "plugins", plugin.id);
  const bundleDir = join(PLUGIN_BUNDLES_DIR, plugin.id);
  await rm(bundleDir, { recursive: true, force: true });
  await mkdir(join(bundleDir, "vendor"), { recursive: true });
  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  // Only what the service needs. `react` is the browser half's peer, the upstream package's own
  // peers are the DSH host it came from, and a `workspace:` dependency is the frame runtime the
  // browser half imports -- none of which this bundle has or needs.
  const dependencies = Object.fromEntries(
    Object.entries(manifest.dependencies ?? {}).filter(([, spec]) => !String(spec).startsWith("workspace:")),
  );
  const installable = { name: manifest.name, version: manifest.version, private: true, type: "module", dependencies };
  await writeFile(join(bundleDir, "package.json"), `${JSON.stringify(installable, null, 2)}\n`);
  for (const file of plugin.files) { await mkdir(dirname(join(bundleDir, file)), { recursive: true }); await copyFile(join(source, file), join(bundleDir, file)); }
  for (const tarball of existsSync(join(source, "vendor")) ? await readdir(join(source, "vendor")) : []) {
    await copyFile(join(source, "vendor", tarball), join(bundleDir, "vendor", tarball));
  }
  const argv = [
    "install", "--prod", "--ignore-workspace", "--prefer-offline",
    "--config.node-linker=hoisted",
    "--config.auto-install-peers=false",
    "--config.strict-peer-dependencies=false",
    `--config.supportedArchitectures.os=${arch.os}`,
    `--config.supportedArchitectures.cpu=${arch.cpu}`,
  ];
  process.stdout.write(`pnpm ${argv.join(" ")} (in ${bundleDir})\n`);
  const run = spawnPnpmSync(argv, { cwd: bundleDir, stdio: "inherit", env: { ...process.env, CI: "true" } });
  if (run.error !== undefined) throw run.error;
  if (run.status !== 0) throw new Error(`pnpm install exited ${run.status}`);
  // `.bin` holds the only symlinks a hoisted install leaves, and nothing runs them.
  await rm(join(bundleDir, "node_modules", ".bin"), { recursive: true, force: true });
  await rm(join(bundleDir, "pnpm-lock.yaml"), { force: true });
  for (const required of [...plugin.files, ...plugin.required(arch)]) {
    if (!existsSync(join(bundleDir, required))) {
      throw new Error(`plugin bundle at ${bundleDir} is missing ${required}; it would not run on ${tripleName}`);
    }
  }
  const entries = await readdir(join(bundleDir, "node_modules"));
  process.stdout.write(`plugin packaged: ${plugin.id} (${entries.length} packages, ${plugin.describe(arch)})\n  to   ${bundleDir}\n`);
}

for (const plugin of SERVICE_PLUGINS) await packPlugin(plugin, triple);

// Shared source, packaged alongside each independent screenshot service.
await mkdir(join(PLUGIN_BUNDLES_DIR, "gear-zero-shared"), { recursive: true });
for (const file of ["capture.mjs", "capture-page.mjs"]) await copyFile(join(REPO_ROOT, "plugins", "gear-zero-shared", file), join(PLUGIN_BUNDLES_DIR, "gear-zero-shared", file));
