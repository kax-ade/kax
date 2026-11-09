import { defineConfig } from "@playwright/test";

// These proofs need the explicit native producer; they do not drive a mock
// export service or silently accept a missing native artifact.
export default defineConfig({
  testDir: "native-e2e",
  testMatch: "authored-saves.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 60_000,
  outputDir: "test-results-authored-saves",
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
});
