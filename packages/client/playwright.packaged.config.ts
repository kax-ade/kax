import { defineConfig } from "@playwright/test";

/**
 * The packaged smoke test, which needs no browser and no dev server.
 *
 * Its own config rather than a project inside `playwright.config.ts` for two reasons, both of which
 * would otherwise make `pnpm test:e2e` worse:
 *
 * - that config declares a `webServer`, and Playwright starts it for *any* run of the file. The
 *   packaged app serves its own assets from inside the executable and has no use for a vite server
 *   on :3100 - which is also the port a sibling worktree is most likely to be holding.
 * - the spec launches the installed application and attaches over CDP itself, so it never touches
 *   the `browser`/`page` fixtures. A `projects: [{ browserName: "chromium" }]` entry would advertise
 *   a browser that is never launched.
 *
 * It is deliberately **not** in `test:e2e`: that suite must pass from a clean checkout, and this one
 * requires an installed artifact. `pnpm --filter @cadre/client test:packaged` runs it once
 * `tauri build` has produced an installer and the installer has been run.
 */
export default defineConfig({
  testDir: "e2e",
  // Anchored to the basename: unanchored, this also claims `unpackaged.spec.ts` or
  // `re-packaged.spec.ts`, which the base config would be excluding at the same time - so a spec
  // could end up in neither run. Same fix as that config's `testIgnore`.
  testMatch: /[\\/]packaged\.spec\.ts$/,
  outputDir: "test-results",
  // One window, one app process. The spec is serial within itself and there is nothing to gain from
  // launching several copies of an installed desktop application at once.
  workers: 1,
  // Launching an app, waiting for a webview, and booting the VS Code workbench is slower than a page
  // load, and a first run also pays WebView2's own cold start.
  timeout: 180_000,
  // `list` for a human watching, `html` so a CI failure has something to upload. Playwright's
  // tracing is deliberately **not** configured: it attaches to contexts the `browser` fixture
  // creates, and this suite connects to one over CDP itself, so `use.trace` would produce nothing
  // and imply otherwise. `test-results/` still collects the error context per failed test.
  reporter: [["list"], ["html", { open: "never" }]],
});
