import { defineConfig } from "@playwright/test";
import base from "./playwright.config.js";

/**
 * The screenshot capture run — `pnpm --filter @cadre/client screenshots`.
 *
 * Its own config for one reason: `playwright.config.ts` now **globs** `e2e/` so that a new spec runs
 * by default (issue #227), and the price of that is a `testIgnore` — which Playwright applies to a
 * file named explicitly on the command line too. `playwright test e2e/screenshots.spec.ts` therefore
 * reports "No tests found" against the base config, however deliberately it was typed.
 *
 * Everything else is inherited, `webServer` included: the captures need the same vite dev server the
 * suite does. Only the file selection differs, so this cannot drift from the suite's port handling,
 * viewport or timeouts.
 *
 * `testIgnore` is dropped rather than narrowed. `testMatch` below already admits exactly one file, so
 * an ignore list would only be a second place to keep in step with the first.
 */
const { testIgnore: _excludedFromTheSuite, ...inherited } = base;

// Anchored to the basename for the reason the base config's `testIgnore` is: an unanchored
// `/screenshots\.spec\.ts/` matches `visual-screenshots.spec.ts` too, and would quietly adopt it
// into the capture run.
//
// `projects` is replaced, not inherited: the base config's `timing` project carries its own
// `testMatch`, which would otherwise pull the roster timing spec into every capture run, and its
// `chromium` project carries a `testIgnore` that excludes this very file.
export default defineConfig({
  ...inherited,
  testMatch: /[\\/]screenshots\.spec\.ts$/,
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
