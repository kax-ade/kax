import { defineConfig } from "vitest/config";

/**
 * Unit and in-process e2e tests. The smoke harness under `test/` is deliberately excluded: it runs
 * the *built* engine, so it belongs to the build gate (`pnpm --filter cadre test:smoke`) rather than
 * to a run that must work on a tree that has never been built.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
  },
});
