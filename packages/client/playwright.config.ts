import os from "node:os";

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

/**
 * **One quarter of the cores, because a worker here is a Monaco editor rather than a unit test.**
 *
 * Playwright's default is half the cores, and with `fullyParallel` below that default is what
 * decides whether this suite is fast or merely broken. Measured on a 32-core machine:
 *
 * | workers | wall clock | result |
 * |---|---|---|
 * | file-parallel (the old default) | 178s | 258 passed |
 * | 16 (Playwright's default here) | 73s | **4 failed** |
 * | 8 (this) | 83s | 258 passed |
 *
 * The four were `scenarios.spec.ts`'s fence-colouring case and three `workbench.spec.ts` markdown
 * cases, and none of them failed on their logic: one waited 25s for a fence to tokenize, two gave
 * a locator 5s to find an element, and the third slept a flat 1000ms and asserted the preview had
 * stopped scrolling. Every one is a fixed time budget missed because sixteen Monaco instances were
 * dividing the machine between them. They are not order-dependent, so `test.describe.serial` would
 * have been the wrong instrument — it would have serialised cases that race nothing, and left the
 * starvation to reappear wherever the next tight timeout happened to be.
 *
 * Trading 10s against those four is the deal on offer, and the suite is still 2.1x faster than it
 * was. The floor of 1 keeps a small CI runner from over-subscribing itself; on such a runner this
 * lands at or below Playwright's default, so sharding across runners stays the lever there, not
 * this number.
 *
 * **`availableParallelism`, not `cpus().length`.** The two agree on a developer's machine and
 * disagree on exactly the host this needs to be right about: `cpus()` reports the machine's
 * processors, while the self-hosted runners are containers that may be pinned to a couple of them.
 * A two-core container on a 32-core host would read 32, take 8 workers, and reproduce the
 * starvation this constant exists to prevent — on the runner rather than here, where nobody is
 * watching it happen. `CADRE_E2E_WORKERS` overrides both when even that is wrong.
 */
const WORKERS = Number(process.env.CADRE_E2E_WORKERS) ||
  Math.max(1, Math.floor((os.availableParallelism?.() ?? 4) / 4));

export default defineConfig({
  testDir: "e2e",
  /**
   * **Parallel within a file, not merely across files.** Playwright's default gives each *file* to
   * one worker, so a file's own cases run one after another however many cores are idle — and this
   * suite's weight is concentrated in exactly the wrong shape for that. `workbench.spec.ts` holds
   * 80 of the 259 cases, so it was one worker's serial queue and therefore the run's floor:
   * measured at **159.6s alone against 37.4s parallel (4.3x)**, and the whole suite at
   * **178s against 74s**.
   *
   * That also explains the CI figure in `globalTimeout` below. 18m45s on a runner with
   * `workbench.spec.ts` at 8.3 of those minutes is not a slow machine, it is a machine that was
   * never allowed to use itself; and because CI shards by file, no amount of sharding could reach
   * inside the one file that dominates.
   *
   * No spec needed `test.describe.serial` to survive this: the cases in this suite carry their own
   * state, and the four that failed on the first parallel run failed on CPU starvation rather than
   * ordering. `WORKERS` above is where that is dealt with, and why it is a quarter of the cores
   * rather than Playwright's half.
   *
   * New specs: keep files small — CI shards by file, so cases concentrated in one file are one
   * worker's queue no matter how many runners are free — and put genuinely order-dependent cases
   * in a `test.describe.serial` block rather than relying on the order they happen to be declared.
   */
  fullyParallel: true,
  workers: WORKERS,
  /**
   * **The suite is this directory, minus the three files named here.** `test:e2e` used to enumerate
   * its specs instead, and an enumerated list fails silently in one direction: a spec that is
   * written, committed and never added to it is, from CI's point of view, indistinguishable from a
   * spec that was never written. Three of them had accumulated — `a11y`, `palette-alpha` and
   * `spawn-mode`, the last carefully rewritten by the TypeScript-daemon retirement and then never
   * run to confirm the rewrite was right, which is how `palette-alpha` came to assert a button
   * alpha the component had deliberately stopped having. Issue #227.
   *
   * So the default is now *runs*, and skipping is the explicit act — an entry below, which a diff
   * shows and a reviewer can argue with. All three current entries are files a bare `playwright test`
   * must not sweep up, for reasons that are not "it is unstable":
   *
   * - `packaged.spec.ts` needs an **installed application**: it launches one and attaches over CDP,
   *   so in this run it would fail on a clean checkout for a reason unrelated to the change under
   *   test. It has its own config — see `playwright.packaged.config.ts`.
   * - `screenshots.spec.ts` **asserts nothing.** It is the view-the-GUI tool from
   *   `docs/gui-dev-framework.md`: one `page.screenshot` per entry in `SCENARIO_IDS`, 140 of them,
   *   which is ~20 CI-minutes of captures no job would look at. `playwright.screenshots.config.ts`
   *   is how `pnpm screenshots` still runs it, because `testIgnore` also filters a file named
   *   explicitly on the command line (measured: `playwright test e2e/packaged.spec.ts` reports "No
   *   tests found").
   * - `pty-live-sync.spec.ts` needs a **credentialled `claude`** on the machine and a **trusted
   *   project directory**, and half of it spends real API calls: it drives a real `claude` under a
   *   real PTY (issue #211), which is the only way to see the seam between a terminal's bytes and the
   *   vendor's own transcript. `playwright.pty-live.config.ts` is how it runs
   *   (`pnpm --filter @cadre/client test:pty-live`).
   *
   *   **This is the entry the directory glob made necessary**, and the direction of the error is
   *   worth stating: while the suite was an enumerated list, an unlisted spec simply never ran, and
   *   this one had never been in it. Now that the default *runs*, omitting it would put a billed,
   *   `claude`-dependent spec into every shard of a CI job that has neither.
   *
   * **Anchored to the three exact basenames, and that is not pedantry.** `testIgnore` is matched
   * against the whole path, so the unanchored `/(packaged|screenshots)\.spec\.ts/` this shipped with
   * for one commit would also have excluded `unpackaged.spec.ts`, `new-packaged.spec.ts` or
   * `visual-screenshots.spec.ts` — from bare, explicit, `--grep`ped and `--shard`ed runs alike. A
   * spec that exists and silently never runs is #227 itself, reintroduced by the fix for it. Codex
   * caught it. The third entry is anchored for the same reason and needs it just as much: the two
   * mistakes are symmetrical and both silent, one dropping specs from every shard and the other
   * adding this one to every shard.
   */
  testIgnore: [
    /[\\/]packaged\.spec\.ts$/,
    /[\\/]screenshots\.spec\.ts$/,
    /[\\/]pty-live-sync\.spec\.ts$/,
  ],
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
   */
  globalTimeout: 35 * 60_000,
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
