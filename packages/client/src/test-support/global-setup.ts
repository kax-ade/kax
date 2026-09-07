/**
 * Build the `cadre` the daemon-backed suites drive — **once, before any worker exists.**
 *
 * Shared by vitest (`test.globalSetup`) and Playwright (`globalSetup`), which is the whole point:
 * both need the same binary and neither may build it from inside a test.
 *
 * # Why this is not left to the first test that needs one
 *
 * It was, and it cost two 30-minute CI cancellations. `cargo build` was called through `spawnSync`
 * from `startDaemon`, i.e. from a test body — and `spawnSync` stalls the event loop, so *neither*
 * runner's timeout could fire: vitest's 60 s and Playwright's 180 s are JS timers, and a blocked
 * loop runs no timers. A step that should have failed in a minute ran until the workflow cancelled
 * the job, and a cancelled job publishes no log and no artifact, so the evidence went with it.
 *
 * A global setup has none of those properties. It runs in the runner's own process, before any test
 * is collected, so its cost is visible as its own phase and a failure in it is reported as a failure
 * rather than as a suite that never finished.
 *
 * CI does not compile here at all: one job builds the binary and publishes it, and the rest are
 * handed `CADRE_TEST_BINARY`. See `.github/workflows/ci.yml`. The plugin packages have the same
 * shape of opt-out: `CADRE_PLUGIN_PACKAGES=reuse` skips their build when every package is already
 * built, for the same reason and with the same caveat -- nothing checks that what is reused is
 * current.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCadreBinary } from "./rust-daemon.js";

export default function globalSetup(): void {
  buildCadreBinary();
  buildPluginPackages();
}

const CLIENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGINS_ROOT = resolve(CLIENT_DIR, "..", "..", "plugins");

/**
 * Everything the build below is asked to produce, as the one file that proves each part: a
 * package's `manifest.json` (written last, so it means a whole package), the loader, and -- because
 * the build runs with `CADRE_PLUGIN_TEST_FRAMES=1` -- every `testOnly` frame in `plugin-frames.json`.
 * The package walk is the same one `scripts/build-plugin-packages.mjs` builds from.
 */
function expectedOutputs(): string[] {
  const packages = readdirSync(PLUGINS_ROOT)
    .map((name) => resolve(PLUGINS_ROOT, name))
    .filter((dir) => existsSync(resolve(dir, "manifest.json")))
    .map((dir) => resolve(dir, "dist", "manifest.json"));
  const frames = JSON.parse(readFileSync(resolve(CLIENT_DIR, "plugin-frames.json"), "utf8")) as Record<string, { loader?: boolean; testOnly?: boolean }>;
  const appFrames = Object.entries(frames)
    .filter(([, spec]) => spec.loader === true || spec.testOnly === true)
    .map(([name]) => resolve(CLIENT_DIR, "dist-plugin", `${name}.html`));
  return [...packages, ...appFrames];
}

/**
 * The plugin packages (`plugins/<dir>/dist/`) and the loader (`dist-plugin/`): the vite dev server
 * serves their frames and the plugin pane and widgets load them. `CADRE_PLUGIN_TEST_FRAMES` adds
 * the test-only frames the aseprite specs open.
 *
 * `CADRE_PLUGIN_PACKAGES=reuse` skips the build when everything it would produce already exists.
 * Two reasons to want that: the build runs two `pnpm install`s, and on Windows a live dev daemon
 * holding Asset Studio's `sharp.node` makes the build's `rmSync(dist)` fail with EBUSY.
 * Deliberately not a freshness check: `cpSync` preserves mtimes on Windows, so a timestamp
 * comparison would lie.
 */
function buildPluginPackages(): void {
  if (process.env.CADRE_PLUGIN_PACKAGES === "reuse") {
    const missing = expectedOutputs().filter((file) => !existsSync(file));
    if (missing.length === 0) {
      console.log("[cadre] CADRE_PLUGIN_PACKAGES=reuse: plugin packages reused as built; nothing checks they are current");
      return;
    }
    console.log(`[cadre] CADRE_PLUGIN_PACKAGES=reuse ignored, not built: ${missing.join(", ")}`);
  }
  const result = spawnSync("node", ["scripts/build-plugin-packages.mjs"], { stdio: "inherit", env: { ...process.env, CADRE_PLUGIN_TEST_FRAMES: "1" } });
  if (result.status !== 0) throw new Error(`the plugin packages did not build (exit ${result.status})`);
}
