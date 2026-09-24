import { defineConfig } from "@playwright/test";

/**
 * The browser sign-in pages against a **real `cadre-api`**, with a real Postgres behind it.
 *
 * # Why this is separate from `pnpm test`
 *
 * The unit suite under `src/` runs in jsdom with a stubbed `fetch`, which is the right shape for
 * "does the form show the right sentence" and cannot answer the question #745 was filed about:
 * *does a browser registration actually complete against a relay that requires a proof of work?* A
 * stubbed fetch that returns a fixed challenge and accepts any solution proves the client sent
 * something, not that the server accepted it.
 *
 * # What it needs
 *
 * `DATABASE_URL` naming a Postgres this suite may `CREATE DATABASE` on, **Go on PATH**, and
 * `playwright install chromium`. Without `DATABASE_URL` the run fails in global setup with
 * instructions rather than skipping; see e2e/global-setup.ts for why. `pnpm test:e2e` builds the
 * bundle first, because the suite serves `dist/` -- the artefact a gateway serves, not vite's dev
 * transform.
 *
 * Each test group boots its own `cadre-api` and origin on ports picked at run time (e2e/stack.ts),
 * so there is no port here to collide with another checkout's.
 */
export default defineConfig({
  testDir: "e2e",
  // One file whose groups share a database and whose stacks are booted in `beforeAll`. Serial and
  // one worker: parallel workers would each boot three Go processes against one database.
  workers: 1,
  fullyParallel: false,
  // A proof of work is up to a million SHA-256 digests in the page, each an async SubtleCrypto
  // call. Seconds on a developer machine, and more on a loaded CI runner.
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: { trace: "retain-on-failure" },
  globalSetup: "./e2e/global-setup.ts",
});
