import { defineConfig } from "@playwright/test";

/**
 * The dev-server port, overridable with `CADRE_E2E_PORT`.
 *
 * `reuseExistingServer` adopts whatever is already listening, and it cannot tell one checkout
 * from another - so a vite server left running by a *worktree* silently serves its own app to
 * this checkout's tests, which then pass or fail against code you are not editing. That has
 * happened here more than once. Give each checkout its own port (or export the variable in the
 * worktree) and the collision cannot occur.
 */
const PORT = Number(process.env.CADRE_E2E_PORT ?? 3100);
const ORIGIN = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "e2e",
  // The packaged smoke test has its own config: it needs an installed application, launches it
  // itself and attaches over CDP, so it must not be swept up by a bare `playwright test` here — that
  // would fail on a clean checkout for a reason that has nothing to do with the change under test.
  // See `playwright.packaged.config.ts`.
  testIgnore: /packaged\.spec\.ts/,
  outputDir: "test-results",
  /**
   * Build the `cadre` binary the daemon-backed specs drive, once, before any worker starts. The same
   * file vitest uses; see `src/test-support/global-setup.ts` for why it may not happen inside a test.
   */
  globalSetup: "./src/test-support/global-setup.ts",
  /**
   * A ceiling on the **whole run**, well under the CI job's own.
   *
   * Playwright's per-test timeout cannot save a run from something that stalls the event loop or
   * hangs after the last test, and a job cancelled by the workflow uploads no report and no trace —
   * so the one artifact that would name the offending spec is exactly what gets discarded. This makes
   * that outcome a *failure* instead, with the reporter's output and the `if: failure()` upload
   * intact. 20 minutes against a 2.5-minute suite is not a performance bound; it is a diagnosis one.
   */
  globalTimeout: 20 * 60_000,
  projects: [
    {
      name: "chromium",
      use: { browserName: "chromium" },
    },
  ],
  use: {
    baseURL: ORIGIN,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    // `node node_modules/vite/bin/vite.js`, not `pnpm exec vite`: pnpm runs a dependency-status
    // check first, and when it decides `node_modules` is stale it tries to purge it and aborts
    // with ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY - so the web server fails to start and
    // every test errors for a reason that has nothing to do with the tests.
    command: `node node_modules/vite/bin/vite.js --port ${PORT} --strictPort`,
    url: `${ORIGIN}/scenarios.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
