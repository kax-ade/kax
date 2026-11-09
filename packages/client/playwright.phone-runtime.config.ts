import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "native-e2e", testMatch: "phone-runtime.spec.ts", workers: 1, retries: 0,
  timeout: 60_000, outputDir: "test-results-phone-runtime",
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
});
