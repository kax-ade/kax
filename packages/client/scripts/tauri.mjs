#!/usr/bin/env node
// `pnpm tauri <args>`: build the frame loader, then run the Tauri CLI with the shipped CSP extended
// by the loader's inline-script hash.
//
// The hash has to be known when the CLI starts -- `app.security.csp` is compiled into the binary
// before `beforeBuildCommand` runs -- so the loader is built here first, and the policy is passed
// as a `--config` overlay rather than written into `tauri.conf.json` (which would change a tracked
// file on every build). See `scripts/plugin-frame-csp.mjs`.
//
// The plugin packages are a different matter. For `build` they are left to `beforeBuildCommand`
// (`pnpm build`), because only there does the Tauri CLI set `TAURI_ENV_TARGET_TRIPLE` for a
// `--target` build; building them here too would build every package twice, once for the host. For
// `dev` they are built here, because the dev daemon reads `plugins/*/dist` and nothing else builds
// them on that path.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLoaderFrame, buildPluginPackages } from "./build-plugin-packages.mjs";
import { claudeHostResourcesOverlay } from "./bundle-claude-host.mjs";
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
  if (args[0] === "dev") buildPluginPackages();
  else buildLoaderFrame();
  const overlay = { app: { security: { csp: shippedCsp() } } };
  // The Claude host ships by default (the owner approved redistributing the Agent SDK it inlines,
  // #1366; see `bundle-claude-host.mjs`), so `tauri.conf.json` declares its resource directory and
  // `src-tauri/build.rs` refuses a release build that declares it with no host inside. The only
  // overlay is an opt-out's (`CADRE_BUNDLE_CLAUDE_HOST=0`): a merge-patch `null` that removes the
  // declaration, refused outright on an official build. `beforeBuildCommand` skips building the
  // host under the same variable.
  if (args[0] === "build") {
    const resources = claudeHostResourcesOverlay();
    if (resources !== undefined) overlay.bundle = { resources };
  }
  extra.push("--config", JSON.stringify(overlay));
}
runPnpm(["exec", "tauri", ...args, ...extra]);
