#!/usr/bin/env node
/**
 * Second half of `build:engine` (bundled-daemon design §6): turn `tsup --config
 * tsup.bundle.config.ts`'s output into the directory the desktop app ships as a Tauri
 * `bundle.resources` payload.
 *
 *   dist-engine/
 *     cadre.js                        # the bundle (ESM), what resolveEngineEntry() finds
 *     cadre.js.map
 *     webrtc-node.js                  # the lazily-imported WebRTC entry (see tsup.bundle.config.ts)
 *     webrtc-node.js.map
 *     version.json                    # { cadreVersion, protocolVersion, builtAt }
 *     node_modules/node-datachannel/  # WebRTC addon
 *     node_modules/node-pty/          # terminal addon (pty mode), when this platform has one
 *
 * Addons are copied rather than bundled because they are `.node` binaries; placing them under
 * `dist-engine/node_modules/` is what makes the bare specifiers resolve from the bundle under Node's
 * normal algorithm, with no loader hook and no path rewriting. `node-pty` is reached through
 * `createRequire(import.meta.url)` in `@cadre/adapter`'s pty loader, which resolves relative to
 * `dist-engine/cadre.js` and therefore finds exactly this directory.
 */
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(PACKAGE_DIR, "dist-engine");
const REPO_ROOT = resolve(PACKAGE_DIR, "..", "..");

/** Read a `export const NAME = "x"` out of a source file, so this script needs no built `dist`. */
async function readConst(file, name) {
  const source = await readFile(file, "utf8");
  const match = new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`).exec(source);
  if (match === null) throw new Error(`could not read ${name} from ${file}`);
  return match[1];
}

async function writeVersionFile() {
  const cadreVersion = await readConst(join(PACKAGE_DIR, "src", "version.ts"), "CADRE_VERSION");
  const protocolVersion = await readConst(
    join(REPO_ROOT, "packages", "protocol", "src", "version.ts"),
    "PROTOCOL_VERSION",
  );
  const record = { cadreVersion, protocolVersion, builtAt: new Date().toISOString() };
  await writeFile(join(OUT_DIR, "version.json"), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

/**
 * The two native packages the engine ships beside the bundle.
 *
 * `entries` is what each needs *at runtime* and nothing else: sources, CMake files, test configs and
 * (for `node-pty`) `.pdb` debug symbols are build inputs. The symbols matter — they are 28 of
 * `node-pty`'s 29 MB, so copying the directory wholesale would more than double the engine payload
 * for files no runtime reads.
 *
 * `resolveFrom` exists because pnpm's layout is strict: `node-pty` is a dependency of
 * `@cadre/adapter`, not of this package, so resolving it from here finds nothing. It is resolved from
 * the package that declares it.
 */
const NATIVE_PACKAGES = [
  {
    name: "node-datachannel",
    // `dist/esm/lib/node-datachannel.mjs` requires `../../../build/Release/node_datachannel.node`,
    // so both trees must keep their relative shape.
    entries: ["package.json", "dist", "build/Release", "LICENSE", "README.md"],
    // Present in every install; its absence means the addon was never built.
    requireOneOf: ["build/Release/node_datachannel.node"],
    optional: false,
  },
  {
    name: "node-pty",
    // `lib/utils.js` looks for the addon in `../build/Release`, `../build/Debug` and
    // `../prebuilds/<platform>-<arch>`, in that order. Only the current platform's prebuild is
    // shipped, matching the per-platform engine payload the desktop app already builds.
    entries: [
      "package.json",
      "lib",
      "build/Release",
      `prebuilds/${process.platform}-${process.arch}`,
      "LICENSE",
      "README.md",
    ],
    requireOneOf: [
      "build/Release/pty.node",
      `prebuilds/${process.platform}-${process.arch}/pty.node`,
    ],
    // An `optionalDependencies` entry with prebuilds for darwin and win32 only: a Linux install
    // without a toolchain has none, and the daemon degrades to sdk-only rather than failing.
    optional: true,
    exclude: /\.pdb$/i,
  },
];

/**
 * The installed root of a package, via its main entry and then upwards — `node-datachannel`'s
 * `exports` map does not expose `./package.json`, so it cannot be resolved directly.
 */
function findPackageDir(name, fromFile) {
  const resolver = fromFile === undefined ? require : createRequire(fromFile);
  let dir = dirname(resolver.resolve(name));
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`could not locate the ${name} package root`);
    dir = parent;
  }
}

/** The file a `createRequire` resolving `@cadre/adapter`'s own dependencies is anchored at. */
const ADAPTER_ANCHOR = join(REPO_ROOT, "packages", "adapter", "package.json");

async function copyNativePackage(spec) {
  let sourceDir;
  try {
    sourceDir = findPackageDir(spec.name, spec.optional ? ADAPTER_ANCHOR : undefined);
  } catch (err) {
    if (!spec.optional) throw err;
    process.stdout.write(`  skipped ${spec.name}: not installed on this platform (${err.message})\n`);
    return null;
  }
  const target = join(OUT_DIR, "node_modules", spec.name);
  await rm(target, { recursive: true, force: true });
  await mkdir(dirname(target), { recursive: true });
  for (const entry of spec.entries) {
    const options = { recursive: true, force: true };
    if (spec.exclude !== undefined) options.filter = (source) => !spec.exclude.test(source);
    await cp(join(sourceDir, entry), join(target, entry), options).catch((err) => {
      if (err?.code !== "ENOENT") throw err;
      // LICENSE/README are courtesies; a missing addon is caught by the assertion below.
    });
  }
  const found = [];
  for (const candidate of spec.requireOneOf) {
    // eslint-disable-next-line no-await-in-loop
    const ok = await readFile(join(target, candidate)).then(() => true).catch(() => false);
    if (ok) found.push(candidate);
  }
  if (found.length === 0) {
    throw new Error(
      `${spec.name} is installed without a built addon (none of ${spec.requireOneOf.join(", ")} under ${target})`,
    );
  }
  return target;
}

const version = await writeVersionFile();
const packed = [];
for (const spec of NATIVE_PACKAGES) {
  // eslint-disable-next-line no-await-in-loop
  const target = await copyNativePackage(spec);
  if (target !== null) packed.push(target);
}
process.stdout.write(
  `engine packaged: cadre ${version.cadreVersion}, protocol ${version.protocolVersion}\n`
  + `  bundle  ${join(OUT_DIR, "cadre.js")}\n`
  + packed.map((target) => `  addon   ${target}\n`).join(""),
);
