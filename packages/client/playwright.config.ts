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
   * A ceiling on the **whole run**, under the CI job's own so that a hang is reported rather than
   * cancelled.
   *
   * Playwright's per-test timeout cannot save a run from something that stalls the event loop or
   * hangs after the last test, and a job cancelled by the workflow uploads no report and no trace —
   * so the one artifact that would name the offending spec is exactly what gets discarded. This makes
   * that outcome a *failure* instead, with the reporter's output and the `if: failure()` upload intact.
   *
   * **35 minutes, and the number is measured rather than guessed.** This suite takes 2.4 minutes on
   * a developer machine and **18m45s** on a CI runner — `workbench.spec.ts` alone is 8.3 of those
   * minutes. A first attempt at 20 minutes therefore killed a perfectly healthy run at 19m40s while
   * it was still making progress, which is the failure mode a diagnosis bound must not have: too
   * tight and it becomes the thing that breaks CI. It sits under the workflow's own step and job
   * limits (40 and 45), so the order in which the three can fire is the order that keeps evidence.
   *
   * That 18m45s was a **one-worker** run, which is what CI silently did until `workers` below was
   * set; expect roughly the 8.3-minute floor now. The ceiling is deliberately left where it is —
   * it bounds a hang, and a hang does not get shorter because the happy path did.
   */
  globalTimeout: 35 * 60_000,
  /**
   * **Playwright pins itself to one worker when it sees `CI`, and nothing here had overridden it.**
   * That single line is most of the 18m45s above: a developer machine runs these files across
   * several workers and finishes in 2.4 minutes, while CI ran all 222 tests one after another.
   *
   * Three, and the number comes from the floor rather than from the core count. `fullyParallel` is
   * off (see below), so tests inside one file stay serial and the run can never beat its longest
   * file — `workbench.spec.ts`, 8.3 of those 18.75 minutes. Two workers leave ~9.3 minutes of work
   * on the critical path and so land just above that floor; three reach it; four cannot do better
   * while the floor stands, and would only add contention. Raising this is pointless until
   * `fullyParallel` lands.
   *
   * Local runs keep Playwright's own default (half the cores) — the `undefined` branch — because
   * that is what has always been exercised here. Note what this does *not* change: files already
   * run in parallel on every developer machine, so CI is only catching up to the arrangement the
   * suite is written and tested against, not adopting a new one.
   */
  workers: process.env.CI ? 3 : undefined,
  /*
   * `fullyParallel` stays **off**, and that is a finding rather than an omission.
   *
   * Turning it on would split `workbench.spec.ts` across workers and remove the floor above:
   * measured at CI-equivalent parallelism it took the suite from 3.9 to 3.0 minutes locally. It
   * also failed `restart persistence › a tab left on the terminal view restores on the terminal
   * view`. That test is self-contained, so the cause is more likely two same-file tests contending
   * over the real daemon these specs drive than an ordering assumption — and until that is
   * diagnosed rather than guessed at, flipping it trades a slow suite for an untrustworthy one.
   * `retries` is 0 here, so one flake is a red build.
   */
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
