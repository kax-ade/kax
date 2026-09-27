import { defineConfig, devices } from "@playwright/test";

/**
 * The plugin-frame loader proof's own config — `pnpm --filter @cadre/client test:loader-proof`.
 *
 * `e2e/plugin-frame-loader-blob.spec.ts` proves the one assumption the plugin-packages loader
 * design rests on (spec 2026-09-08 §3.3): a `sandbox="allow-scripts"` frame can `import()` a
 * `blob:` URL it minted itself, under a hash-plus-`blob:` CSP. That has to hold on **both** engines
 * the desktop app ships in — Chromium is WebView2 on Windows, WebKit is WKWebView on macOS and
 * WebKitGTK on Linux — and the main config only knows chromium.
 *
 * # Why a separate config rather than a second project in `playwright.config.ts`
 *
 * The main config carries a `globalSetup` that builds the `cadre` binary and a `webServer` that
 * starts vite, because most of the suite drives the real app. This spec needs neither: its host page
 * is served by `page.route` from a made-up origin. A webkit project in the main config would still
 * pay for both on every run, and would put WebKit into #230's shards, which divide whatever the
 * main config discovers — a WebKit that is only installed on the machines that run this proof.
 *
 * So: two projects, no server, no setup, one file. The main config's chromium project still sweeps
 * the spec up on its own (there is no `testIgnore` entry for it), so the default suite keeps the
 * Chromium half as a regression guard; this config is the way to run the WebKit half.
 *
 * `testMatch` is anchored to the basename for the reason the main config's `testIgnore` array is:
 * an unanchored pattern is matched against the whole path.
 */
export default defineConfig({
  testDir: "e2e",
  testMatch: /[\\/]plugin-frame-loader-blob\.spec\.ts$/,
  outputDir: "test-results",
  fullyParallel: true,
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit-loader-proof", use: { ...devices["Desktop Safari"] } },
  ],
  use: {
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
});
