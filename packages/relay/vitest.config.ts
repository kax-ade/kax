import { defineConfig } from "vitest/config";
// RELAY_LOG_LEVEL defaults to "info" so a deployed relay is never silent again (#15).
// Tests would then drown in request lines, so they opt out here rather than at each of
// the ~18 buildApp call sites; logging.test.ts passes an explicit level and stream.
export default defineConfig({
  test: { environment: "node", env: { RELAY_LOG_LEVEL: "silent" } },
});
