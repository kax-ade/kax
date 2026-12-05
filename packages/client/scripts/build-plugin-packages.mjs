// Build every plugin under `plugins/` into its package directory, `plugins/<dir>/dist/`:
// (No shebang: `vite.config.ts` imports this file, and Vite's config bundler prepends its own
// shims to an imported module, which puts a `#!` line where esbuild refuses it.)
//
//   manifest.json                copied
//   icon.svg | icon.png          copied when one is at the package root (discovered, not declared:
//                                the manifest's `icon` is a glyph/tone pair, never a file name)
//   frame/<contribution>.html    one `vite build -c vite.plugin.config.ts` per editor/widget
//                                contribution (Rollup allows `inlineDynamicImports` for one input)
//   service/…                    the service files, the shared IPC helper, and a hoisted --prod
//                                node_modules for `--target` (the host by default)
//
// `dist/` is what the dev daemon reads (`crates/cadred/src/plugins/packages.rs` walks up to the
// checkout's `plugins/*/dist`), what `pack-sidecar.mjs` copies into the app's `plugin-bundles/`,
// and what `cadre plugin pack` archives. One layout, three consumers.
//
// The app itself ships one frame document that is not a package's: the loader
// (`plugin-frames.json`'s `loader: true` entry), built into `dist-plugin/` where
// `plugin-frame-csp.mjs` hashes it. Package frames run through the loader as `blob:` modules, so
// the loader is the only inline script the shipped policy has to name (spec 2026-09-08 §3.3).
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPnpmSync } from "./pnpm-command.mjs";
import { acquirePluginPackagesLock, pluginPackagesLockPath } from "./plugin-package-lock.mjs";
import { absentPluginsNotice, bundledPluginsMode, FETCH_COMMAND } from "../../../scripts/check-plugins-submodule.mjs";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CORE_PLUGIN_PACKAGE_IDS = JSON.parse(readFileSync(join(PACKAGE_DIR, "core-plugin-packages.json"), "utf8"));
export const PLUGINS_ROOT = resolve(PACKAGE_DIR, "../../plugins");
/** The app's own frame output: the loader. */
export const LOADER_DIST = resolve(PACKAGE_DIR, "dist-plugin");
export const FRAMES = JSON.parse(readFileSync(resolve(PACKAGE_DIR, "plugin-frames.json"), "utf8"));
/**
 * The JS half of `cadre-plugin-ipc`, copied beside each service as `cadre-ipc.mjs`: that is the
 * path the service imports, and in the checkout it is a one-line re-export of this file so the
 * source layout runs too. The copy replaces the shim, so a package never resolves outside itself.
 */
const IPC_HELPER = resolve(PLUGINS_ROOT, "frame-runtime/service-ipc.mjs");
const IPC_HELPER_NAME = "cadre-ipc.mjs";

/**
 * The screenshot capture both Gear Zero services import as `../gear-zero-shared/capture.mjs`. It is
 * source shared across two packages, so each package carries its own copy at `<package>/gear-zero-
 * shared/`, where that relative import lands from `service/service.mjs` -- inside the package, so
 * neither resolves outside itself the way a sibling directory in `plugin-bundles/` would.
 */
const GEAR_ZERO_SHARED = { dir: "gear-zero-shared", files: ["capture.mjs", "capture-page.mjs"] };

/**
 * The code the Unreal services share, imported as `../unreal-shared/<file>` from
 * `service/` and copied to `<package>/unreal-shared/` for the same reason as Gear Zero's.
 *
 * **Every `.mjs` there except the tests**, read off the directory rather than listed: the services
 * import each other's helpers freely and `runs.mjs` spawns `runner.mjs` by its path beside itself, so
 * a list here is one more place a new file has to be named -- and the first time it was not, the
 * package built clean and its service died on `ERR_MODULE_NOT_FOUND` at its first call. The frame
 * sources (`.ts`, `.css`) are bundled into the frames instead, and fixtures are test data.
 */
const UNREAL_SHARED = {
  dir: "unreal-shared",
  // Listed when a package is built, not when this script is imported: a checkout without the
  // submodule still imports it (for `FRAMES` and the tests), and must not fail there.
  files: () => sharedModules(join(PLUGINS_ROOT, "unreal-shared")),
};

/**
 * The `.mjs` modules in a shared source directory, tests and test support left out.
 *
 * **Throws when there are none.** An empty list used to build a package clean whose service then
 * died on `ERR_MODULE_NOT_FOUND` for `../unreal-shared/...` at its first call -- the failure this
 * directory read exists to prevent, moved from a forgotten list entry to a missing directory.
 */
export function sharedModules(dir) {
  const files = existsSync(dir)
    ? readdirSync(dir).filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs") && name !== "test-support.mjs").sort()
    : [];
  if (files.length === 0) throw new Error(`the shared service source ${dir} is missing or holds no modules; the services that import it would not run`);
  return files;
}

/**
 * Every service's files beyond its entry, and what its node_modules must hold to run. `required`
 * are paths relative to `service/` whose absence means the package would not run on the target --
 * checked after the install rather than trusted to it. `files` must not name `cadre-ipc.mjs`: the
 * build writes the real helper there, not the checkout's shim. `shared` is a sibling source
 * directory under `plugins/` whose files are copied to the same name at the package root.
 */
const SERVICES = {
  "cadre.game-design": { hybrid: true, files: ["service.mjs", "store.mjs", "notes.mjs", "images.mjs", "json.mjs", "runtime-boards.mjs", "runtime-board-store.mjs", "catalogue.mjs", "model-actions.mjs", "model-glb.mjs", "model-fbx.mjs", "model-fbx-budget.mjs", "rig-store.mjs", "rig-data.mjs", "film-store.mjs", "film-worker.mjs", "model-retarget.mjs", "model-motion-library.mjs", "motions/index.json", "motions/tracks.bin", "motions/LICENSE", "motions/README.md", "motions/provenance.json", "toolbox.mjs", "toolbox-operations.mjs"], required: () => [join("node_modules", "fflate", "package.json"), join("node_modules", "playwright-core", "package.json"), join("node_modules", "pngjs", "package.json")] },
  "cadre.phone-check": { hybrid: true, files: ["browser-dependencies.mjs"], required: () => [join("node_modules", "playwright-core", "package.json")] },
  "cadre.asset-studio": {
    hybrid: true,
    files: ["service.mjs", "storage.mjs", "workspace.mjs", "images.mjs", "pixel/ase-codec.js", "pixel/editor.js", "pixel/LICENSE"],
    shared: { dir: "game-design", files: ["catalogue.mjs", "store.mjs", "notes.mjs", "images.mjs", "json.mjs"] },
    // `sharp` is native and per-platform: the *target's* binary, or the build fails.
    required: (arch) => [join("node_modules", "@img", arch.sharp), join("node_modules", "saxes", "saxes.js")],
  },
  "cadre.gear-zero-help": {
    hybrid: true,
    files: ["service.mjs"],
    shared: GEAR_ZERO_SHARED,
    // Pure JS: `playwright-core` drives the Chrome already on the machine, and downloads no browser.
    required: () => [join("node_modules", "playwright-core", "package.json"), join("node_modules", "pngjs", "package.json")],
  },
  "cadre.gear-zero-sync": {
    hybrid: true,
    files: ["service.mjs"],
    shared: GEAR_ZERO_SHARED,
    // Pure JS: `playwright-core` drives the Chrome already on the machine, and downloads no browser.
    required: () => [join("node_modules", "playwright-core", "package.json"), join("node_modules", "pngjs", "package.json")],
  },
  // The Unreal services are plain Node with no dependencies: they read the project as text and run
  // the engine's own tools. Nothing to install, so nothing platform-specific to require.
  "cadre.unreal-build": { files: ["service.mjs", "handlers.mjs"], shared: UNREAL_SHARED, required: () => [] },
  "cadre.unreal-project": { files: ["service.mjs", "handlers.mjs"], shared: UNREAL_SHARED, required: () => [] },
  "cadre.unreal-test": { files: ["service.mjs", "handlers.mjs", "results.mjs"], shared: UNREAL_SHARED, required: () => [] },
  // The Python under `editor/` is not run by Node: the service hands it to the Unreal editor, by
  // its path beside the service, so it ships at that path.
  "cadre.unreal-crash-triage": { files: ["service.mjs", "handlers.mjs", "crashes.mjs", "minidump.mjs", "symbolize.mjs"], shared: UNREAL_SHARED, required: () => [] },
  "cadre.unreal-content-audit": { files: ["service.mjs", "handlers.mjs", "editor/audit.py"], shared: UNREAL_SHARED, required: () => [] },
  "cadre.unreal-datatable": { files: ["service.mjs", "handlers.mjs", "schema.mjs", "table.mjs", "editor/reimport.py"], shared: UNREAL_SHARED, required: () => [] },
  "cadre.unreal-insights": { files: ["service.mjs", "handlers.mjs", "analysis.mjs"], shared: UNREAL_SHARED, required: () => [] },
  "cadre.unreal-assets": { files: ["service.mjs", "handlers.mjs", "editor/export.py"], shared: UNREAL_SHARED, required: () => [] },
  "cadre.unreal-live": { files: ["service.mjs", "handlers.mjs", "remote.mjs", "editor/cadre_live.py"], shared: UNREAL_SHARED, required: () => [] },
  "cadre.ui-studio": {
    files: ["service.mjs"],
    // Pure JS (`pngjs`), plus the GDScript worker the service launches inside Godot and the script
    // it runs for a runtime capture.
    required: () => [
      join("node_modules", "ui-studio", "godot", "worker.gd"),
      join("node_modules", "ui-studio", "godot", "capture.gd"),
      join("node_modules", "pngjs", "package.json"),
    ],
  },
  // No dependencies: the Perforce service shells out to `p4`, which is on the machine (or is not,
  // and says so). Keeping it dependency-free is deliberate -- a packaged `node_modules` here would
  // buy nothing and would have to be installed per target.
  "cadre.perforce": {
    files: ["service.mjs", "p4.mjs", "bindings.mjs"],
    required: () => [],
  },
  // The Git plugin's file-status service (`cadre.vcsStatusProvider@1`): dependency-free, it shells
  // out to `git`, as the Perforce one does to `p4`.
  "cadre.git-panel": {
    files: ["service.mjs", "status.mjs"],
    required: () => [],
  },
};

/** `{ id, dir, manifest }` for every `plugins/<dir>/manifest.json`. */
export function listPackages(root = PLUGINS_ROOT) {
  return readdirSync(root).sort().flatMap((name) => {
    const dir = join(root, name);
    const manifestPath = join(dir, "manifest.json");
    if (!statSync(dir).isDirectory() || !existsSync(manifestPath)) return [];
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    return [{ id: manifest.id, dir, manifest }];
  });
}

/** Providers are embedded in the daemon; these core packages must accompany every desktop app. */
export function requireCorePluginPackages(packages) {
  const missing = CORE_PLUGIN_PACKAGE_IDS.filter((id) => !packages.some((pkg) => pkg.id === id));
  if (missing.length > 0) {
    throw new Error(`missing core plugin packages: ${missing.join(", ")}. Every desktop app must bundle them. Run: ${FETCH_COMMAND}`);
  }
  for (const id of CORE_PLUGIN_PACKAGE_IDS) {
    if (packages.filter((pkg) => pkg.id === id).length > 1) throw new Error(`duplicate core plugin package: ${id}`);
  }
  return packages;
}

/** Check the built manifest and its files, which are what packaging and the daemon actually use. */
export function verifyBuiltPackage({ id, dir }, triple) {
  return verifyPackageFiles(id, join(dir, "dist"), triple);
}

function verifyPackageFiles(id, dist, triple) {
  const path = join(dist, "manifest.json");
  if (!existsSync(path)) throw new Error(`${id} is not built; run scripts/build-plugin-packages.mjs --target ${triple}`);
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (manifest.id !== id) throw new Error(`${id}: built manifest has a different plugin id: ${manifest.id}`);
  const missing = missingFrameOutputs(manifest, dist);
  if (missing.length > 0) throw new Error(`${id}: ${missing.join(", ")} was not built; run scripts/build-plugin-packages.mjs --target ${triple}`);
  verifyServiceFiles(manifest, triple, join(dist, "service"));
  return dist;
}

/** Runs at bundling time too, so a debug installer cannot ship the dev resource placeholders. */
export function verifyCorePluginBundles(root = join(PACKAGE_DIR, "src-tauri", "plugin-bundles"), triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple()) {
  const packages = requireCorePluginPackages(existsSync(root) ? listPackages(root) : []);
  for (const pkg of packages.filter((pkg) => CORE_PLUGIN_PACKAGE_IDS.includes(pkg.id))) {
    verifyPackageFiles(pkg.id, pkg.dir, triple);
  }
}

/**
 * Which `plugin-frames.json` entry builds each frame-bearing contribution, and where it lands.
 *
 * Every kind that names an `entry` is here -- an editor, a widget, a panel section, a panel view.
 * A kind that carries a frame document and is missing from this filter would be a contribution whose
 * document is never built, which fails silently at the one place it matters: the package ships
 * without it and the daemon refuses to serve what is not there.
 */
export function frameOutputs(manifest, frames = FRAMES) {
  return manifest.contributions.filter((c) => c.kind === "editor" || c.kind === "widget" || c.kind === "panelSection" || c.kind === "panelView").map((c) => {
    const spec = frames[c.id];
    if (spec === undefined || spec.plugin !== manifest.id) throw new Error(`no plugin-frames.json entry builds ${c.id}`);
    return { name: c.id, entry: spec.entry, spec, out: c.entry };
  });
}

/** pnpm's `supportedArchitectures` vocabulary for a target triple, so `sharp` resolves for it. */
export function pnpmArchitecture(tripleName) {
  const os = tripleName.includes("windows") ? "win32" : tripleName.includes("darwin") ? "darwin" : "linux";
  const cpu = tripleName.startsWith("aarch64") ? "arm64" : "x64";
  return { os, cpu, sharp: `sharp-${os}-${cpu}` };
}

function run(argv, opts) {
  const result = spawnPnpmSync(argv, { stdio: "inherit", ...opts });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`pnpm ${argv.join(" ")} exited ${result.status}`);
}

/** One single-file frame document, `outDir/outFile`, from the `plugin-frames.json` entry `name`. */
export function buildFrame(name, outDir, outFile) {
  run(["exec", "vite", "build", "-c", "vite.plugin.config.ts"], {
    cwd: PACKAGE_DIR,
    env: { ...process.env, CADRE_PLUGIN_FRAME: name, CADRE_PLUGIN_FRAME_OUT: outDir, CADRE_PLUGIN_FRAME_FILE: outFile },
  });
}

/** The loader frame the app itself ships, into `dist-plugin/` where the CSP script hashes it. */
export function buildLoaderFrame() {
  const loader = Object.entries(FRAMES).find(([, spec]) => spec.loader === true);
  if (loader === undefined) throw new Error("plugin-frames.json names no `loader: true` entry");
  rmSync(LOADER_DIST, { recursive: true, force: true });
  buildFrame(loader[0], LOADER_DIST, `${loader[0]}.html`);
}

/**
 * The files under `dist/service/` a package must hold to run on `triple`: the manifest's service
 * entry, the IPC helper it imports, and every platform-specific path its `SERVICES` row names.
 * `[]` for a package with no service entry. `pack-sidecar.mjs` checks the same list before it
 * copies a package, so a build that died inside `pnpm install` is refused there with the same
 * sentence it would have failed with here.
 */
export function requiredServiceFiles(manifest, triple) {
  const table = SERVICES[manifest.id];
  const service = manifest.contributions.find(
    (c) =>
      c.kind === "service" &&
      (!(c.runtime === "native" && (!c.entry || c.entry.startsWith("bin/"))) || table?.hybrid === true) &&
      (c.entry !== undefined || (c.runtime ?? "node") === "node"),
  );
  if (service === undefined) return [];
  if (typeof service.entry !== "string" || service.entry.length === 0) throw new Error(`${manifest.id} needs a service entry`);
  if (table === undefined) throw new Error(`${manifest.id} declares a service entry but scripts/build-plugin-packages.mjs lists no files for it`);
  if (table.files.includes(IPC_HELPER_NAME)) throw new Error(`${manifest.id}'s files list names ${IPC_HELPER_NAME}; the build writes the shared helper there itself`);
  const isHybridNative = service.runtime === "native" && service.entry.startsWith("bin/") && table.hybrid === true;
  const entryFile = isHybridNative ? table.files[0] : service.entry.replace(/^service\//, "");
  return [entryFile, IPC_HELPER_NAME, ...table.required(pnpmArchitecture(triple))];
}

/** Throws unless every file `requiredServiceFiles` names is under `serviceDir`. */
export function verifyServiceFiles(manifest, triple, serviceDir) {
  for (const required of requiredServiceFiles(manifest, triple)) {
    if (!existsSync(join(serviceDir, required))) {
      throw new Error(`plugin package ${manifest.id} is missing ${required}; it would not run on ${triple}`);
    }
  }
}

/**
 * The icon file at a package root, or `undefined`. Probed rather than read off the manifest, and in
 * the same order the daemon probes (`crates/cadred/src/plugins/packages.rs::icon_file_name`):
 * `icon.svg` wins over `icon.png`. The manifest's `icon` is a glyph/tone pair the client draws, so
 * nothing declares this name and a package cannot claim a file it does not have.
 */
export function packageIconFile(dir) {
  return ["icon.svg", "icon.png"].find((name) => existsSync(join(dir, name)));
}

/**
 * The frame documents `manifest` names that are **not** under `dist`: what a package built as far as
 * its manifest but missing a frame it declares would fail on at runtime. `[]` for a whole package.
 *
 * `manifest.json` is written last, so on its own it means "this build finished" -- but it is written
 * by *a* build, and a package is written in place. Run this against a `dist` a concurrent build
 * wiped and the manifest can still be there while the frame the peer had not written yet is gone.
 * That is exactly the package `CADRE_PLUGIN_PACKAGES=reuse` would otherwise hand the daemon: one
 * whose manifest lists a contribution whose document is not on disk, which the daemon then refuses
 * to serve. `pack-sidecar.mjs` refuses the same shape before it copies.
 */
export function missingFrameOutputs(manifest, dist) {
  const frames = manifest.contributions.filter((c) => c.kind === "editor" || c.kind === "widget" || c.kind === "panelSection" || c.kind === "panelView");
  for (const frame of frames) {
    if (typeof frame.entry !== "string" || frame.entry.length === 0) throw new Error(`${manifest.id} needs a frame entry for ${frame.kind}`);
  }
  return frames
    .map((c) => c.entry)
    .filter((entry) => !existsSync(join(dist, entry)))
    .concat(agentFiles(manifest).filter((path) => !existsSync(join(dist, path))));
}

/**
 * What a manifest's skills and prompts are, as package paths: each skill's directory and each
 * prompt's file. Named by convention (`skills/<name>`, `prompts/<name>.md`), so a manifest carries no
 * path, and copied whole by {@link buildPackage} -- a package missing one is refused on load.
 */
export function agentFiles(manifest) {
  return [
    ...(manifest.skills ?? []).map((skill) => `skills/${skill.name}`),
    ...(manifest.prompts ?? []).map((prompt) => `prompts/${prompt.name}.md`),
  ];
}

/**
 * What `CADRE_PLUGIN_PACKAGES=reuse` would be reusing that is not there: a package with no
 * `dist/manifest.json` (the file written last, so it means a whole package), a loader that was never
 * built, or a package whose **built** manifest is present but names a frame document that is not
 * (`missingFrameOutputs`). Empty means every package is whole and may be reused.
 *
 * It reads the **built** `dist/manifest.json`, not the source `plugins/<dir>/manifest.json`, because
 * the built one is what the daemon, `pack-sidecar.mjs` and `cadre plugin pack` all read. The two can
 * disagree -- reuse explicitly permits stale output -- and the source is the wrong side of that
 * disagreement in both directions: a frame renamed in source but still correctly present under its
 * old name in the built manifest would be refused as missing, and a frame the built manifest names
 * that source has since dropped would never be checked at all. The built manifest is also re-parsed
 * here for the same reason: an unreadable or unparseable `dist/manifest.json` is a package nothing
 * can consume, so it is a reason to rebuild rather than to wave through.
 */
export function pluginPackageReuseProblems(root = PLUGINS_ROOT, distPluginDir = LOADER_DIST) {
  const problems = [];
  for (const { id, dir } of listPackages(root)) {
    const dist = join(dir, "dist");
    const builtManifest = join(dist, "manifest.json");
    if (!existsSync(builtManifest)) {
      problems.push(`${id} is not built`);
      continue;
    }
    let manifest;
    let missing;
    try {
      manifest = JSON.parse(readFileSync(builtManifest, "utf8"));
      // `missingFrameOutputs` reads `manifest.contributions`, so a *shape* the daemon would refuse
      // (`null`, `{}`, `{"contributions":null}`) throws there just as a parse error would. Checked
      // inside this `try` so every way the file can be unusable is one reuse problem -- and so this
      // returns "rebuild" rather than throwing out of the test global setup, which calls this before
      // its build fallback and would otherwise abort the whole suite on a manifest the build itself
      // would have replaced.
      if (!Array.isArray(manifest?.contributions)) {
        throw new Error("it has no `contributions` array");
      }
      missing = missingFrameOutputs(manifest, dist);
    } catch (error) {
      problems.push(`${id} has an unreadable manifest: ${error.message}`);
      continue;
    }
    if (missing.length > 0) problems.push(`${id} names a frame it did not build: ${missing.join(", ")}`);
  }
  // Every `loader: true` entry, not just the first: `find` would hide a second one whose document
  // was never built, and the app ships whatever this set names.
  for (const [name, spec] of Object.entries(FRAMES)) {
    if (spec.loader === true && !existsSync(join(distPluginDir, `${name}.html`))) {
      problems.push(`the loader frame ${name}.html is not built`);
    }
  }
  return problems;
}

/**
 * One package. `manifest.json` is written **last**: a build that dies inside `pnpm install` leaves a
 * directory with frames and no `node_modules`, and without its manifest that directory is not a
 * package to anything that reads one (`listPackages` here, `pack-sidecar.mjs`, the daemon).
 */
export function buildPackage({ id, dir, manifest }, triple) {
  const dist = join(dir, "dist");
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  if (existsSync(join(dir,"third-party"))) cpSync(join(dir,"third-party"),join(dist,"third-party"),{recursive:true});
  const icon = packageIconFile(dir);
  if (icon) cpSync(join(dir, icon), join(dist, icon));
  for (const frame of frameOutputs(manifest)) {
    buildFrame(frame.name, join(dist, "frame"), frame.out.replace(/^frame\//, ""));
  }
  if (requiredServiceFiles(manifest, triple).length > 0) buildService(dir, dist, manifest, triple);
  copyNativeServiceBinary(dir, dist, manifest, triple);
  for (const path of agentFiles(manifest)) {
    mkdirSync(dirname(join(dist, path)), { recursive: true });
    cpSync(join(dir, path), join(dist, path), { recursive: true });
  }
  cpSync(join(dir, "manifest.json"), join(dist, "manifest.json"));
  console.log(`[cadre] plugin package built: ${id} -> ${dist}`);
}

/**
 * The `pnpm-workspace.yaml` a service's standalone install runs under: the target's architecture,
 * so optional per-platform binaries resolve for it, and dependency build scripts skipped without
 * failing (pnpm 11 otherwise refuses an install that ignored one; the prebuilt binary arrives as an
 * optional dependency, so nothing here needs to compile).
 */
export function serviceInstallSettings(arch) {
  return `supportedArchitectures:\n  os: [${arch.os}]\n  cpu: [${arch.cpu}]\nstrictDepBuilds: false\n`;
}

/**
 * `dist/service/`: the entry and its sibling files, the versioned upstream tarball and a hoisted
 * `node_modules` (no symlinks -- Tauri's resource bundler does not preserve them). A standalone
 * install rather than `pnpm deploy`: deploy records its `--prod` and linker settings in the
 * workspace's own `node_modules`, and every later `pnpm` command then refuses to run until the
 * tree is reinstalled. For a cross-target build a platform-specific binary is resolved for the
 * *target*, and its absence fails the build rather than shipping the host's.
 */
function assertSafeNativeEntry(pluginId, label, entry) {
  if (typeof entry !== "string" || !entry.startsWith("bin/")) {
    throw new Error(`${pluginId}: ${label} native entry must be under bin/ (got ${JSON.stringify(entry)})`);
  }
  const name = entry.slice("bin/".length);
  if (name === "." || name === ".." || !/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(`${pluginId}: ${label} native entry has an invalid executable name (${JSON.stringify(entry)})`);
  }
  return entry;
}

/**
 * Every native executable entry (`bin/<name>`) declared by a manifest, across both
 * `kind: "service"` (`runtime: "native"`) and `kind: "agentProvider"` (`drivers[].runtime: "native"`).
 */
export function nativeBinaryEntries(manifest) {
  const entries = [];
  for (const c of manifest.contributions ?? []) {
    if (c.kind === "service" && c.runtime === "native") {
      // Legacy test fixtures may use a JS entry with runtime "native"; only native bin/ entries
      // are packaged as executables (requiredServiceFiles handles legacy non-bin entries).
      if (typeof c.entry === "string" && c.entry.startsWith("service/")) continue;
      entries.push(assertSafeNativeEntry(manifest.id, "service", c.entry));
    } else if (c.kind === "agentProvider") {
      for (const driver of c.provider?.drivers ?? []) {
        if (driver.runtime === "native") {
          entries.push(assertSafeNativeEntry(manifest.id, `agentProvider driver ${driver.id ?? "?"}`, driver.entry));
        }
      }
    }
  }
  return entries;
}

/**
 * Build the native Rust plugin workspace (`plugins/Cargo.toml`) once when any package declares a
 * `runtime: "native"` service or agent provider driver. Honors `CADRE_NATIVE_PLUGINS_SKIP_BUILD=1`
 * (reuse prebuilt binaries) and `CADRE_NATIVE_PLUGINS_PROFILE=release|debug` (defaults to `debug`).
 */
function buildNativePluginWorkspace(packages, triple) {
  const nativePackages = packages.filter((pkg) => nativeBinaryEntries(pkg.manifest).length > 0);
  if (nativePackages.length === 0) return;
  const manifestPath = join(PLUGINS_ROOT, "Cargo.toml");
  if (!existsSync(manifestPath)) return;
  if (process.env.CADRE_NATIVE_PLUGINS_SKIP_BUILD === "1") return;
  const host = hostTriple();
  const cross = triple !== host;
  if (cross && process.env.CADRE_NATIVE_PLUGINS_CROSS !== "1") {
    console.log(`[cadre] skipping native Rust plugin cargo build for foreign target ${triple} (host is ${host})`);
    return;
  }
  const profile = process.env.CADRE_NATIVE_PLUGINS_PROFILE === "release" ? "release" : "debug";
  const argv = ["build", "--manifest-path", manifestPath, "--workspace"];
  if (profile === "release") argv.push("--release");
  if (cross) argv.push("--target", triple);
  const cargoEnv = { ...process.env };
  if (!cargoEnv.RUSTUP_TOOLCHAIN && cargoEnv.DAEMON_RUST_TOOLCHAIN) {
    cargoEnv.RUSTUP_TOOLCHAIN = cargoEnv.DAEMON_RUST_TOOLCHAIN;
  }
  console.log(`[cadre] building native plugin workspace: cargo ${argv.join(" ")}`);
  execFileSync("cargo", argv, { cwd: PLUGINS_ROOT, stdio: "inherit", env: cargoEnv });
}

/**
 * Copy every `runtime: "native"` executable (`bin/<name>`, with `.exe` on Windows targets) into
 * `<dist>/bin/` when the manifest declares one (service or agentProvider driver). Looks beside the
 * package first (`<dir>/bin/`) and falls back to `plugins/target/[<triple>/]{release,debug}/`.
 */
function copyNativeServiceBinary(dir, dist, manifest, triple) {
  const entries = nativeBinaryEntries(manifest);
  if (entries.length === 0) return;
  const isWin = typeof triple === "string" ? triple.includes("windows") : process.platform === "win32";
  const targetDir = process.env.CARGO_TARGET_DIR || join(PLUGINS_ROOT, "target");
  const cross = typeof triple === "string" && triple !== hostTriple();
  const preferredProfile = process.env.CADRE_NATIVE_PLUGINS_PROFILE === "release" ? "release" : "debug";
  const fallbackProfile = preferredProfile === "release" ? "debug" : "release";
  for (const entry of entries) {
    const binName = entry.replace(/^bin\//, "");
    const fileName = isWin && !binName.toLowerCase().endsWith(".exe") ? `${binName}.exe` : binName;
    const candidates = cross
      ? [
          join(dir, "bin", triple, fileName),
          join(targetDir, triple, preferredProfile, fileName),
          join(targetDir, triple, fallbackProfile, fileName),
        ]
      : [
          join(dir, "bin", fileName),
          ...(typeof triple === "string"
            ? [
                join(targetDir, triple, preferredProfile, fileName),
                join(targetDir, triple, fallbackProfile, fileName),
              ]
            : []),
          join(targetDir, preferredProfile, fileName),
          join(targetDir, fallbackProfile, fileName),
        ];
    const found = candidates.find((candidate) => existsSync(candidate));
    if (found === undefined) {
      if (process.env.CADRE_NATIVE_PLUGINS_ALLOW_FOREIGN_SKIP === "1" && cross) {
        console.log(`[cadre] skipping missing foreign native binary ${fileName} for ${manifest.id} (${triple})`);
        continue;
      }
      throw new Error(`native plugin package ${manifest.id} is missing binary ${fileName} (checked ${candidates.join(", ")})`);
    }
    mkdirSync(join(dist, "bin"), { recursive: true });
    cpSync(found, join(dist, "bin", fileName));
  }
}

function buildService(dir, dist, manifest, triple) {
  const table = SERVICES[manifest.id];
  const arch = pnpmArchitecture(triple);
  const out = join(dist, "service");
  mkdirSync(join(out, "vendor"), { recursive: true });
  for (const file of table.files) {
    mkdirSync(dirname(join(out, file)), { recursive: true });
    cpSync(join(dir, file), join(out, file), { recursive: true });
  }
  if (table.shared !== undefined) {
    const sharedFiles = typeof table.shared.files === "function" ? table.shared.files() : table.shared.files;
    for (const file of sharedFiles) {
      mkdirSync(join(dist, table.shared.dir), { recursive: true });
      cpSync(join(PLUGINS_ROOT, table.shared.dir, file), join(dist, table.shared.dir, file));
    }
  }
  if (!existsSync(IPC_HELPER)) throw new Error(`the shared service IPC helper is missing at ${IPC_HELPER}`);
  cpSync(IPC_HELPER, join(out, IPC_HELPER_NAME));
  const vendor = join(dir, "vendor");
  if (existsSync(vendor)) {
    for (const tarball of readdirSync(vendor)) cpSync(join(vendor, tarball), join(out, "vendor", tarball));
  }
  // Only what the service needs. `react` is the browser half's peer, the upstream package's own
  // peers are the DSH host it came from, and a `workspace:` dependency is the frame runtime the
  // browser half imports -- none of which this directory has or needs.
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const dependencies = Object.fromEntries(
    Object.entries(pkg.dependencies ?? {}).filter(([, spec]) => !String(spec).startsWith("workspace:")),
  );
  const installable = { name: pkg.name, version: pkg.version, private: true, type: "module", dependencies };
  writeFileSync(join(out, "package.json"), `${JSON.stringify(installable, null, 2)}\n`);
  // The target architecture goes in a workspace file of the service's own, not on the command
  // line: pnpm ignores `--config.supportedArchitectures.os=…`, so a cross-target build resolved the
  // *host's* `sharp` and `verifyServiceFiles` refused it. Being the nearest workspace file also
  // keeps this install out of the checkout's workspace, which `--ignore-workspace` did before.
  writeFileSync(join(out, "pnpm-workspace.yaml"), serviceInstallSettings(arch));
  const argv = [
    "install", "--prod", "--prefer-offline",
    "--config.node-linker=hoisted",
    "--config.auto-install-peers=false",
    "--config.strict-peer-dependencies=false",
  ];
  console.log(`pnpm ${argv.join(" ")} (in ${out}, for ${arch.os}-${arch.cpu})`);
  run(argv, { cwd: out, env: { ...process.env, CI: "true" } });
  // `.bin` holds the only symlinks a hoisted install leaves, and nothing runs them.
  rmSync(join(out, "node_modules", ".bin"), { recursive: true, force: true });
  rmSync(join(out, "pnpm-lock.yaml"), { force: true });
  rmSync(join(out, "pnpm-workspace.yaml"), { force: true });
  verifyServiceFiles(manifest, triple, out);
}

/**
 * A target triple for the host, inferred from Node's own view of it, for a machine with no
 * `rustc` (CI's node and e2e jobs). Only the `{os, cpu}` half is load-bearing -- it is all
 * `pnpmArchitecture` reads -- but the shape is kept so error messages and `--target` name the same
 * kind of thing whichever way the host was identified.
 */
export function inferredHostTriple(platform = process.platform, arch = process.arch) {
  const cpu = arch === "arm64" ? "aarch64" : "x86_64";
  const os = platform === "win32" ? "pc-windows-msvc" : platform === "darwin" ? "apple-darwin" : "unknown-linux-gnu";
  return `${cpu}-${os}`;
}

/**
 * The host's target triple: `rustc`'s when there is one, so the string matches what
 * `pack-sidecar.mjs` and `tauri build` use byte for byte; else inferred from Node, and said so.
 */
export function hostTriple() {
  let probe;
  try {
    probe = execFileSync("rustc", ["-vV"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    const inferred = inferredHostTriple();
    console.log(`[cadre] rustc is not available; host triple inferred from node as ${inferred}`);
    return inferred;
  }
  const line = probe.split(/\r?\n/).find((l) => l.startsWith("host:"));
  if (line === undefined) throw new Error("rustc -vV printed no host line");
  return line.slice("host:".length).trim();
}

/**
 * Every package, plus the loader. `TAURI_ENV_TARGET_TRIPLE` is what the Tauri CLI sets in the
 * environment of `beforeBuildCommand` for a `tauri build --target …`, which is how a cross-target
 * packaging run gets packages for the target rather than the host.
 *
 * **Held under a lock**, because the build is in place: it empties each `plugins/<dir>/dist/` and
 * writes the frames back into it over several child processes, so a second invocation running at
 * the same time wipes the first one's output from under it and dies on a file that was there a
 * moment ago (see `plugin-package-lock.mjs`). Two `pnpm tauri dev` starts, or a dev start beside a
 * `tauri build` or the test global setup, is enough. The second waits for the first.
 */
export function buildPluginPackages(triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple()) {
  // An unfetched submodule lists no packages. That is an outside contributor's checkout, and the
  // loader is still built so the app runs with no bundled plugins (#740) -- unless this build is
  // one that must ship them (CI, an official build), where `bundledPluginsMode` throws instead.
  if (bundledPluginsMode(resolve(PACKAGE_DIR, "../..")) === "absent") {
    console.log(absentPluginsNotice("only the frame loader is built and no plugin package is"));
    buildLoaderFrame();
    return;
  }
  const release = acquirePluginPackagesLock(pluginPackagesLockPath(PLUGINS_ROOT), {
    onWait: (holder) => console.log(
      `[cadre] another plugin-package build holds the lock (pid ${holder?.pid ?? "?"}, since ${holder?.startedAt ?? "?"}); waiting`,
    ),
  });
  try {
    const packages = requireCorePluginPackages(listPackages());
    buildNativePluginWorkspace(packages, triple);
    buildLoaderFrame();
    for (const pkg of packages) buildPackage(pkg, triple);
  } finally {
    release();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv.indexOf("--target");
  buildPluginPackages(target >= 0 ? process.argv[target + 1] : undefined);
}
