import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/**
 * Unit tests for the browser sign-in pages.
 *
 * jsdom, because every one of these is a React form: the thing under test is what happens between a
 * keystroke and a sentence on screen. `src/**\/*.test.ts(x)` only -- the Playwright spec in `e2e/`
 * boots a real `cadre-api` and belongs to a different runner (see playwright.config.ts).
 *
 * No i18n setup: `src/i18n.ts` initialises on import and resolves to English when there is no
 * `navigator.languages`, which is the case in jsdom. `vitest.setup.ts` carries the one real gap --
 * this Node's own `localStorage` global shadows jsdom's, and throws.
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./vitest.setup.ts"],
    restoreMocks: true,
  },
});
