#!/usr/bin/env node
// `pnpm build:mobile`: typecheck, then `vite build --mode capacitor`, with CADRE_BUILD_TARGET set so
// the plugin requirement (`scripts/check-plugins-submodule.mjs`) does not apply - the phone app
// carries no plugins. A script rather than an inline `VAR=x` so it works on Windows shells too.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const env = { ...process.env, CADRE_BUILD_TARGET: "capacitor" };
const run = (args) => {
  const result = spawnSync(process.execPath, args, { stdio: "inherit", env, cwd: resolve(here, "..") });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
run([resolve(here, "tsc.mjs"), "-b"]);
run([resolve(here, "../node_modules/vite/bin/vite.js"), "build", "--mode", "capacitor"]);
