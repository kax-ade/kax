#!/usr/bin/env node
// `pnpm tauri <args>`: build the plugin packages and the frame loader, then run the Tauri CLI with
// the shipped CSP extended by the loader's inline-script hash.
//
// The hash has to be known when the CLI starts -- `app.security.csp` is compiled into the binary
// before `beforeBuildCommand` runs -- so the loader is built here first, and the policy is passed
// as a `--config` overlay rather than written into `tauri.conf.json` (which would change a tracked
// file on every build). See `scripts/plugin-frame-csp.mjs`.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPluginPackages } from "./build-plugin-packages.mjs";
import { shippedCsp } from "./plugin-frame-csp.mjs";
import { spawnPnpmSync } from "./pnpm-command.mjs";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

function runPnpm(argv) {
  const result = spawnPnpmSync(argv, { cwd: PACKAGE_DIR, stdio: "inherit" });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const extra = [];
if (args[0] === "dev" || args[0] === "build") {
  buildPluginPackages();
  extra.push("--config", JSON.stringify({ app: { security: { csp: shippedCsp() } } }));
}
runPnpm(["exec", "tauri", ...args, ...extra]);
