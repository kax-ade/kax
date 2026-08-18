import { defineConfig } from "@playwright/test";

/**
 * The live-PTY suite's own config — `pnpm --filter @cadre/client test:pty-live`.
 *
 * `e2e/pty-live-sync.spec.ts` drives a **real `claude` under a real PTY** (issue #211), which means
 * it needs a credentialled CLI on the machine, a trusted project directory, and — for half of its
 * cases — real API spend. So it must not be swept into the default suite, and since #227 (merged as
 * #294) made `test:e2e` a bare `playwright test` over `e2e/`, "not listed" is no longer how a spec
 * stays out: the main config's `testIgnore` array holds it and this config is the way in.
 *
 * The same arrangement `playwright.packaged.config.ts` has, and for the same class of reason — a
 * spec whose preconditions are properties of the machine rather than of the code under test. It also
 * keeps the file out of #230's shards, which divide whatever the main config discovers.
 *
 * # What differs from the main config, and why
 *
 * - **No `globalTimeout`.** The main config bounds a shard so a hang is reported rather than
 *   cancelled; this suite is run by hand, one case can legitimately sit for four minutes waiting on
 *   a real model, and a global bound would be a number invented to look careful.
 * - **`workers: 1`, `retries: 0`, `fullyParallel: false`.** Each case starts a real `claude`. Two at
 *   once would contend for the same `~/.claude` and the same credentials, and a retry would spend
 *   money twice for a failure that has already been recorded.
 * - **`trace: "on"`.** The run is manual and rare; a failure that has to be reproduced by spending
 *   API calls again is a failure worth keeping the trace for unconditionally.
 */
const PORT = Number(process.env.CADRE_E2E_PORT ?? 3100);
const ORIGIN = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "e2e",
  /*
    Anchored to the basename, for the reason the base config's `testIgnore` array is and
    `playwright.packaged.config.ts` / `playwright.screenshots.config.ts` both say at their own
    `testMatch`: an unanchored `/pty-live-sync\.spec\.ts/` is matched against the whole path, so it
    would also admit a `visual-pty-live-sync.spec.ts` into a run that spends money. The ignore and the
    match have to be anchored the same way or a file can end up in neither run, or in both.

    Written from scratch rather than spread from `playwright.config.ts`, which is why there is no
    `testIgnore` to delete here — `playwright.screenshots.config.ts` has to drop the base's, because
    Playwright applies `testIgnore` even to a file named explicitly on the command line.
  */
  testMatch: /[\\/]pty-live-sync\.spec\.ts$/,
  outputDir: "test-results",
  globalSetup: "./src/test-support/global-setup.ts",
  workers: 1,
  retries: 0,
  fullyParallel: false,
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  use: {
    baseURL: ORIGIN,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    screenshot: "only-on-failure",
    trace: "on",
  },
  webServer: {
    command: `node node_modules/vite/bin/vite.js --port ${PORT} --strictPort`,
    url: `${ORIGIN}/scenarios.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
