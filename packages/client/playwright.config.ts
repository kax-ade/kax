import os from "node:os";

import { defineConfig } from "@playwright/test";

import { e2eWorkerCount } from "./src/test-support/e2e-workers";
// @ts-expect-error plain ESM build helper: with or without plugins/ (#740).
import { absentPluginsNotice, pluginsMode } from "./scripts/bundled-plugins.mjs";

/*
  Every spec drives the scenario harness, which is built on the bundled plugins' fixtures, so a
  checkout without plugins/ (#740) runs no e2e at all -- and says so, rather than starting a dev
  server whose scenario page cannot resolve its imports and timing out spec by spec. Where the
  plugins are required (CADRE_REQUIRE_PLUGINS=1 in CI, or an official build) `pluginsMode` throws
  instead, so CI can never reach this exit.
*/
if (pluginsMode() === "absent") {
  console.log(absentPluginsNotice("the e2e suite is not run: every spec drives the plugin-built scenario harness"));
  process.exit(0);
}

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
 * **Playwright's own default, with a ceiling of eight.**
 *
 * A worker here is a Chromium running Monaco, not a unit test, and past a certain absolute number
 * of them the machine stops keeping up with the suite's fixed time budgets. Measured on a 32-core
 * developer machine:
 *
 * | workers | wall clock | result |
 * |---|---|---|
 * | file-parallel (before `fullyParallel`) | 178s | 258 passed |
 * | 16 (Playwright's default at 32 cores) | 73s | **4 failed** |
 * | 8 (the ceiling) | 82s | 258 passed |
 *
 * The four were `scenarios.spec.ts`'s fence-colouring case and three `workbench.spec.ts` markdown
 * cases, and none failed on its logic: one waited 25s for a fence to tokenize, two gave a locator
 * 5s, the fourth slept a flat second and asserted the preview had stopped scrolling. Fixed budgets,
 * missed. They are not order-dependent, so `test.describe.serial` would have been the wrong
 * instrument — it serialises cases that race nothing and leaves the starvation to resurface at the
 * next tight timeout.
 *
 * **A ceiling rather than a ratio, and that correction was expensive enough to record.** This first
 * shipped as `cores / 4`, reasoning that each worker wants four cores. The CI runner then read six
 * cores, took *one* worker, and ran the suite in **14 minutes against `main`'s 5.9** — the change
 * sold as a speed-up was a 2.4x regression everywhere it actually mattered, because the same
 * arithmetic that trims 16 to 8 on a large machine trims 3 to 1 on a small one. Three workers on
 * six cores is demonstrably fine; sixteen on thirty-two is not. So the quantity to bound is the
 * absolute number of browsers, and below the ceiling Playwright's own default is left alone.
 *
 * `availableParallelism`, not `cpus().length`: the runners are containers that may be pinned to a
 * few processors of a much larger host, and `cpus()` reports the host's. `CADRE_E2E_WORKERS`
 * overrides the lot.
 *
 * **And bounded by memory too, which this rule originally was not.** Cores were the only scarce
 * resource on the machine the ceiling was measured on; on the organisation's Linux runner — six
 * processors to 4,917 MiB — memory is, and three browsers on it drove free memory to 139 MiB and
 * timed out every `rollback.spec.ts` case that boots a workbench. `e2eWorkerCount` carries that
 * arithmetic and the evidence for it, so both can be asserted against machine shapes nobody here
 * has: see `src/test-support/e2e-workers.ts`.
 */
const WORKERS = Number(process.env.CADRE_E2E_WORKERS) ||
  e2eWorkerCount({
    cores: os.availableParallelism?.() ?? 4,
    totalMib: os.totalmem() / (1024 * 1024),
  });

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
   * That also explained the CI figure this file used to quote. 18m45s on a runner with
   * `workbench.spec.ts` at 8.3 of those minutes was not a slow machine, it was a machine that was
   * never allowed to use itself; and because CI shards by file, no amount of sharding could reach
   * inside the one file that dominates. **Measured after: the same step is 171-206s on the same
   * fleet** — a 6x cut, and the answer to issue #230, which is why no sharding matrix was added.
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
   * **Two retries on CI, none locally** — because a single timing hiccup on a shared runner was
   * failing the whole job, and the job is what everyone else's merge waits on.
   *
   * The evidence for it, from two consecutive `main` runs on 2026-09-09 (the code state between
   * them differs by one commit that touches none of it):
   *
   * | run | runner | workers | failures |
   * |---|---|---|---|
   * | 34377124031 | `desktopshanda-runner-06` | 8 | 11: dialog-focus, palette-alpha, path-picker x6, plugin-scene-assets, plugin-theme x2 |
   * | 34377814842 | `desktopshanda-runner-04` | 8 | 6: chat-list-roster-size, interactions x3, log-row-alignment x2 |
   *
   * **The two sets do not intersect**, which is what says contention rather than product: no
   * change can break eleven specs in one run and a disjoint six in the next. It is not starvation
   * inside the container either -- both report 126,422 MiB total and 16+ processors, so the
   * `workers` arithmetic above is reading its machine correctly. The evidence points to co-located runners
   * oversubscribing one host: the four `desktopshanda` agents share one, each reads all of its
   * processors, and on 2026-09-25 that host was measured to carry every hard e2e failure of two
   * days while the other runners carried none. The arithmetic cannot see the other agents, so
   * `ci.yml` pins `CADRE_E2E_WORKERS` to four, the count the healthy runners compute for
   * themselves; see the comment on its e2e `Test` step.
   *
   * Retries do not hide any of it. Playwright reports a test that needed one as **flaky**, so the
   * count stays in the run's own output, and a genuinely broken test fails all three attempts --
   * the two deterministic specs this fleet was red on for twenty hours would have stayed red.
   * A green run costs nothing extra: only failures are re-run.
   *
   * Locally it stays 0. A retry there would turn "I just broke this" into a pause and then a pass,
   * which is the one place that reading matters most.
   */
  retries: process.env.CI ? 2 : 0,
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
   * The five latest green main runs on 2026-10-05 took 12m26s-14m50s (runs 37308685081,
   * 37323207297, 37327161759, 37345325184, 37352540927). Both attempts of run 37446997456
   * hit the old 15-minute limit while progressing, leaving 63 and 76 tests unrun out of 833.
   * The suite now enumerates 1,325 tests. Run 43197986565 completed 431 in 25 minutes and
   * left 826 unrun, so the former bound described an older 833-test suite rather than this one.
   * Ninety minutes covers the measured current workload with runner variance. This bounds hangs,
   * not performance, and remains below the workflow step (95m) and job (120m) limits so Playwright
   * can write its report before an outer timeout discards the evidence.
   */
  globalTimeout: 90 * 60_000,
  /**
   * **`timing` runs alone, after everything else.** It holds the one spec that asserts a wall-clock
   * budget (`chat-list-roster-size`, 30ms per title frame), and a wall-clock budget measured beside
   * every other worker measures the neighbours. Measured 2026-10-18: alone (`--workers=1`) the frame
   * costs 7.2-8.0ms on every commit from 583728d9 to today's main, the same as when the budget was set
   * on 2026-08-29 - while inside the parallel suite CI read it climbing from 8ms to 22ms on
   * hnd-runner-01 and 30-37ms on liu-linux-01, which failed it. The code had not slowed; the suite
   * around it had grown.
   *
   * It *depends on* `chromium` rather than the other way round, so a focused run of any other spec
   * (`pnpm test:e2e e2e/x.spec.ts`) does not drag the timing spec in. The costs: when `chromium` fails
   * this project is reported as not run, and running the roster spec on its own pulls in the whole
   * suite unless you pass `--no-deps`.
   */
  projects: [
    {
      name: "chromium",
      use: { browserName: "chromium" },
      testIgnore: [
        /[\\/]packaged\.spec\.ts$/,
        /[\\/]screenshots\.spec\.ts$/,
        /[\\/]pty-live-sync\.spec\.ts$/,
        /[\\/]chat-list-roster-size\.spec\.ts$/,
      ],
    },
    {
      name: "timing",
      use: { browserName: "chromium" },
      testMatch: /[\\/]chat-list-roster-size\.spec\.ts$/,
      dependencies: ["chromium"],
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
