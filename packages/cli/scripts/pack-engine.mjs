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
 *     node_modules/node-datachannel/  # the one native addon, beside the bundle rather than in it
 *
 * The addon is copied rather than bundled because it is a `.node` binary; placing it under
 * `dist-engine/node_modules/` is what makes the bare specifier `node-datachannel` resolve from
 * `webrtc-node.js` under Node's normal algorithm, with no loader hook and no path rewriting.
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
 * Resolved rather than hardcoded: pnpm's layout is not a path anyone should be spelling out. Via the
 * main entry and then upwards, because `node-datachannel`'s `exports` map does not expose
 * `./package.json`.
 */
function findAddonDir() {
  let dir = dirname(require.resolve("node-datachannel"));
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("could not locate the node-datachannel package root");
    dir = parent;
  }
}

async function copyNativeAddon() {
  const addonDir = findAddonDir();
  const target = join(OUT_DIR, "node_modules", "node-datachannel");
  await rm(target, { recursive: true, force: true });
  await mkdir(dirname(target), { recursive: true });
  // Only what the addon needs at runtime. `dist/esm/lib/node-datachannel.mjs` requires
  // `../../../build/Release/node_datachannel.node`, so both trees must keep their relative shape;
  // the package's sources, CMake files and test config are build inputs and are left behind.
  for (const entry of ["package.json", "dist", "build/Release", "LICENSE", "README.md"]) {
    await cp(join(addonDir, entry), join(target, entry), { recursive: true, force: true })
      .catch((err) => {
        if (err?.code !== "ENOENT") throw err;
        // LICENSE/README are courtesies; a missing `dist` or `build/Release` is fatal and is caught
        // by the assertion below rather than here.
      });
  }
  const addon = join(target, "build", "Release", "node_datachannel.node");
  await readFile(addon).catch(() => {
    throw new Error(`node-datachannel is installed without a built addon (${addon} is missing)`);
  });
  return target;
}

const version = await writeVersionFile();
const addon = await copyNativeAddon();
process.stdout.write(
  `engine packaged: cadre ${version.cadreVersion}, protocol ${version.protocolVersion}\n`
  + `  bundle  ${join(OUT_DIR, "cadre.js")}\n`
  + `  addon   ${addon}\n`,
);
