#!/usr/bin/env node
// Build every plugin frame into `dist-plugin/`: one `vite build -c vite.plugin.config.ts` per frame,
// because each frame is a single-file document (`inlineDynamicImports`) and Rollup allows that for
// exactly one input. The frame list is `plugin-frames.json`, shared with both vite configs; the
// `loader` entry is the host-side loader document, not a frame, and is not built here yet.
import { readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPnpmSync } from "./pnpm-command.mjs";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_FRAME_NAMES = Object.entries(JSON.parse(readFileSync(resolve(PACKAGE_DIR, "plugin-frames.json"), "utf8"))).filter(([, spec]) => !spec.loader && (!spec.testOnly || process.env.CADRE_PLUGIN_TEST_FRAMES === "1")).map(([name]) => name);

export function buildPluginFrames() {
  rmSync(resolve(PACKAGE_DIR, "dist-plugin"), { recursive: true, force: true });
  for (const frame of PLUGIN_FRAME_NAMES) {
    const result = spawnPnpmSync(["exec", "vite", "build", "-c", "vite.plugin.config.ts"], {
      cwd: PACKAGE_DIR,
      stdio: "inherit",
      env: { ...process.env, CADRE_PLUGIN_FRAME: frame },
    });
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0) throw new Error(`the ${frame} plugin frame did not build (exit ${result.status})`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) buildPluginFrames();
