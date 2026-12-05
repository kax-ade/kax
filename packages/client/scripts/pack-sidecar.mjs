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
import { copyFile, cp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listPackages, requireCorePluginPackages, verifyBuiltPackage } from "./build-plugin-packages.mjs";
import { bundledPluginsMode } from "../../../scripts/check-plugins-submodule.mjs";
import {
  CLAUDE_HOST_RESOURCE_DIR,
  CLAUDE_HOST_SWITCH,
  bundleClaudeHost,
  claudeHostBundled,
} from "./bundle-claude-host.mjs";
import { bundleSandboxRuntime } from "./bundle-sandbox-runtime.mjs";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TAURI_DIR = join(PACKAGE_DIR, "src-tauri");
const REPO_ROOT = resolve(PACKAGE_DIR, "..", "..");
const CRATES_MANIFEST = join(REPO_ROOT, "crates", "Cargo.toml");
const PLUGINS_MANIFEST = join(REPO_ROOT, "plugins", "Cargo.toml");

/** The cargo package that owns the `cadre` binary (`[[bin]] name = "cadre"`). */
const CLI_PACKAGE = "cadre-cli";

/** The first-party native Rust agent-provider plugins bundled beside `cadre`. */
const NATIVE_PROVIDER_PLUGINS = [
  {
    id: "cadre.claude",
    vendor: "claude",
    cargoPackage: "cadre-provider-claude",
    bin: "cadre-provider-claude",
  },
  {
    id: "cadre.codex",
    vendor: "codex",
    cargoPackage: "cadre-provider-codex",
    bin: "cadre-provider-codex",
  },
  {
    id: "cadre.gemini",
    vendor: "gemini",
    cargoPackage: "cadre-acp",
    bin: "cadre-provider-gemini",
  },
];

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
  const argv = [
    "build",
    "--manifest-path",
    CRATES_MANIFEST,
    "-p",
    CLI_PACKAGE,
  ];
  if (profile === "release") argv.push("--release");
  if (cross) argv.push("--target", triple);
  process.stdout.write(`cargo ${argv.join(" ")}\n`);
  const run = spawnSync("cargo", argv, { stdio: "inherit" });
  if (run.error !== undefined) throw run.error;
  if (run.status !== 0) throw new Error(`cargo build exited ${run.status}`);

  if (existsSync(PLUGINS_MANIFEST)) {
    const pluginArgv = [
      "build",
      "--manifest-path",
      PLUGINS_MANIFEST,
      "--locked",
      ...NATIVE_PROVIDER_PLUGINS.flatMap((p) => ["-p", p.cargoPackage]),
    ];
    if (profile === "release") pluginArgv.push("--release");
    if (cross) pluginArgv.push("--target", triple);
    process.stdout.write(`cargo ${pluginArgv.join(" ")}\n`);
    const pluginRun = spawnSync("cargo", pluginArgv, { stdio: "inherit" });
    if (pluginRun.error !== undefined) throw pluginRun.error;
    if (pluginRun.status !== 0) throw new Error(`cargo build (plugins) exited ${pluginRun.status}`);
  }
}

/**
 * Cargo's target directory for `manifestPath`, asked of cargo rather than assumed.
 */
function targetDirectory(manifestPath = CRATES_MANIFEST, fallback = join(REPO_ROOT, "crates", "target")) {
  const probe = spawnSync(
    "cargo",
    ["metadata", "--manifest-path", manifestPath, "--format-version", "1", "--no-deps"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (probe.status === 0) {
    const directory = JSON.parse(probe.stdout).target_directory;
    if (typeof directory === "string" && directory !== "") return directory;
  }
  process.stdout.write(
    `note: \`cargo metadata\` did not report a target directory for ${manifestPath}; assuming ${fallback}\n`,
  );
  return fallback;
}

/**
 * Where cargo left a workspace binary. `--target` moves the output under a per-triple directory,
 * so a host build is read from `target/<profile>` and a cross build from `target/<triple>/<profile>`.
 */
function builtWorkspaceBinary(name, triple, cross, manifestPath = CRATES_MANIFEST, fallback = join(REPO_ROOT, "crates", "target")) {
  const suffix = triple.includes("windows") ? ".exe" : "";
  const root = targetDirectory(manifestPath, fallback);
  return join(cross ? join(root, triple, profile) : join(root, profile), `${name}${suffix}`);
}

function builtBinary(triple, cross) {
  return builtWorkspaceBinary("cadre", triple, cross);
}

// Packaging always requires the core set, even for a local, non-official installer. Development
// and tests can still run without the private submodule, but cannot produce an incomplete app.
const pluginPackages = requireCorePluginPackages(bundledPluginsMode(REPO_ROOT) === "present" ? listPackages() : []);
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
// The plugin packages: every `plugins/<dir>/dist/` that `scripts/build-plugin-packages.mjs` built
// (manifest, icon, `frame/`, and `service/` with its real `node_modules` where there is one),
// copied whole into `plugin-bundles/<id>/`. `tauri.conf.json` bundles that one directory
// (`bundle.resources`); the app hands it to the daemon as `CADRE_PLUGIN_ROOT`, which reads each
// package's `manifest.json`. The daemon never runs a checkout's copy from an installed app.
//
// The packages are **copied, not built, here**: `build-plugin-packages.mjs` owns the layout and
// the per-target `node_modules`, and this script only checks that each package is built *for this
// target* -- its manifest, its frames, its service entry and the native paths `requiredServiceFiles`
// names for the triple -- and copies it. A package whose `pnpm install` died has no manifest
// (the build writes it last) and is refused as unbuilt; one installed for another platform is
// refused by the native-path check. A cross-target build gets target packages because the Tauri
// CLI sets `TAURI_ENV_TARGET_TRIPLE` in the environment of `beforeBuildCommand`, where `pnpm build`
// runs that script and `buildPluginPackages` reads the variable.
//
// **No Node runtime is packaged.** It used to be a second `externalBin`, ~30 MiB per platform
// fetched from nodejs.org here. The daemon now finds Node on the machine it runs on, or the person
// chooses or downloads one from Settings › Connection (`crates/cadred/src/node_runtime.rs`) --
// which is where the download moved to, digest-checked, for the machine that actually needs it.
// ---------------------------------------------------------------------------------------------

const PLUGIN_BUNDLES_DIR = join(TAURI_DIR, "plugin-bundles");

/** Every built package into `plugin-bundles/<id>/`, which `tauri.conf.json` bundles whole. */
async function packPlugins(tripleName) {
  await rm(PLUGIN_BUNDLES_DIR, { recursive: true, force: true });
  // `bundle.resources` names `plugin-bundles/`, and a release build refuses a resource directory
  // that does not exist -- so it is created even when nothing goes into it.
  await mkdir(PLUGIN_BUNDLES_DIR, { recursive: true });
  for (const pkg of pluginPackages) {
    const { id } = pkg;
    const dist = verifyBuiltPackage(pkg, tripleName);
    const bundleDir = join(PLUGIN_BUNDLES_DIR, id);
    await cp(dist, bundleDir, { recursive: true });
    process.stdout.write(`plugin packaged: ${id}\n  to   ${bundleDir}\n`);
  }
  const providerManifestsDir = join(REPO_ROOT, "packages", "protocol", "schema", "generated", "provider-plugins");
  for (const provider of NATIVE_PROVIDER_PLUGINS) {
    const binSource = builtWorkspaceBinary(
      provider.bin,
      tripleName,
      cross,
      PLUGINS_MANIFEST,
      join(REPO_ROOT, "plugins", "target"),
    );
    if (!existsSync(binSource)) {
      throw new Error(
        `no native provider worker at ${binSource}. Run \`cargo build -p ${provider.cargoPackage}${
          profile === "release" ? " --release" : ""
        }${cross ? ` --target ${tripleName}` : ""}\` in ${dirname(PLUGINS_MANIFEST)} first.`,
      );
    }
    const bundleDir = join(PLUGIN_BUNDLES_DIR, provider.id);
    const binDir = join(bundleDir, "bin");
    const binSuffix = tripleName.includes("windows") ? ".exe" : "";
    const binDest = join(binDir, `${provider.bin}${binSuffix}`);
    await mkdir(binDir, { recursive: true });
    if (!existsSync(join(bundleDir, "manifest.json"))) {
      await copyFile(join(providerManifestsDir, `${provider.vendor}.json`), join(bundleDir, "manifest.json"));
    }
    await copyFile(binSource, binDest);
    const { size: binSize } = await stat(binDest);
    process.stdout.write(
      `native provider plugin packaged: ${provider.id} (${(binSize / 1024 / 1024).toFixed(1)} MiB)\n`
        + `  from ${binSource}\n`
        + `  to   ${bundleDir}\n`,
    );
  }
}

await packPlugins(triple);

await bundleSandboxRuntime();
process.stdout.write(`sandbox runtime packaged\n  to   ${join(TAURI_DIR, "sandbox-runtime")}\n`);

// ---------------------------------------------------------------------------------------------
// The Claude host: `packages/claude-host` bundled into `claude-host/host.mjs`, its own resource
// directory rather than a `plugin-bundles/` entry. **Built by default** — the owner approved shipping
// the Agent SDK it inlines (#1366) — and skipped only for `CADRE_BUNDLE_CLAUDE_HOST=0`; see
// `scripts/bundle-claude-host.mjs`. A failed bundle fails this script and so the build. On an
// opt-out the directory is removed, so a host bundled by an earlier run is not left looking like
// this build's output.
// ---------------------------------------------------------------------------------------------

const CLAUDE_HOST_DIR = join(TAURI_DIR, CLAUDE_HOST_RESOURCE_DIR);
if (claudeHostBundled()) {
  const size = await bundleClaudeHost(join(CLAUDE_HOST_DIR, "host.mjs"));
  process.stdout.write(`claude host packaged: ${(size / 1024 / 1024).toFixed(2)} MiB\n  to   ${CLAUDE_HOST_DIR}\n`);
} else {
  await rm(CLAUDE_HOST_DIR, { recursive: true, force: true });
  process.stdout.write(`claude host not packaged: ${CLAUDE_HOST_SWITCH}=0 opted this build out\n`);
}
