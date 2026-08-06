import { defineConfig } from "vitest/config";

/** The smoke harness: spawns the built engine, so it needs a `pnpm --filter cadre build` first. */
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // One daemon at a time: the harness owns whole processes and their state dirs.
    fileParallelism: false,
  },
});
