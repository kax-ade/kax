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
 * handed `CADRE_TEST_BINARY`. See `.github/workflows/ci.yml`.
 */
import { spawnSync } from "node:child_process";
import { buildCadreBinary } from "./rust-daemon.js";

export default function globalSetup(): void {
  buildCadreBinary();
  buildPluginFrame();
}

/**
 * The plugin packages (`plugins/<dir>/dist/`) and the loader (`dist-plugin/`): the vite dev server
 * serves their frames and the plugin pane and widgets load them. `CADRE_PLUGIN_TEST_FRAMES` adds
 * the test-only frames the aseprite specs open.
 */
function buildPluginFrame(): void {
  const result = spawnSync("node", ["scripts/build-plugin-packages.mjs"], { stdio: "inherit", env: { ...process.env, CADRE_PLUGIN_TEST_FRAMES: "1" } });
  if (result.status !== 0) throw new Error(`the plugin packages did not build (exit ${result.status})`);
}
