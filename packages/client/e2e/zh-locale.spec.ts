import { mkdirSync } from "node:fs";
import { expect } from "@playwright/test";
import { test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * Visual proof that the Chinese catalog actually reaches the screen.
 *
 * Every other check in this change is a logic check: the suite proves the *English* is unchanged,
 * and the typecheck proves the Chinese catalog is complete. Neither can tell you that a Chinese
 * string was ever rendered, that the lazy chunk resolved, or that CJK glyphs are not tofu -- which
 * is the one failure a user would actually notice.
 */
/*
 * Scenarios that render their surface directly.
 *
 * Deliberately excludes any scenario that drives itself through `AutoClickByLabel`
 * (`registry.tsx:5122` clicks "add workspace"): those locate a control by its *English* accessible
 * name, so under a Chinese UI the click never lands and the page never reports ready. That is a
 * property of the fixture harness rather than of the product -- a real user clicks the button they
 * can see -- and the English screenshot and e2e runs are unaffected, so the harness is left alone
 * and those scenarios simply are not captured in Chinese.
 */
const SCENARIOS = [
  "settings-appearance",
  "settings-connection",
  "settings-about",
  "session-transcript",
  "spawn-interface-chat",
  "shell-terminal",
];

test.beforeAll(() => {
  mkdirSync("screenshots", { recursive: true });
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    // The stored preference, read by `loadSettings()` during module evaluation.
    localStorage.setItem("cadre.settings", JSON.stringify({ locale: "zh-CN" }));
    // And the host language, which is what `locale: "system"` resolves against.
    //
    // Both are needed, and finding that out is the reason this spec exists. Seeding only the
    // stored setting left `settings-about` rendering entirely in English: several scenarios build
    // their store without going through `loadSettings()`, so `locale` stays at its `"system"`
    // default and resolves against `navigator.language` -- `en-US` in Chromium. Spoofing the host
    // covers those, and exercises the `"system"` branch of `resolveHostLocale` while it is at it.
    Object.defineProperty(navigator, "languages", { get: () => ["zh-CN", "zh"], configurable: true });
    Object.defineProperty(navigator, "language", { get: () => "zh-CN", configurable: true });
  });
});

for (const id of SCENARIOS) {
  test(`renders ${id} in Chinese`, async ({ page }) => {
    await gotoScenario(page, id);
    /*
     * Wait for the signal, not for a duration. `changeLocale` sets `documentElement.lang` only
     * after the dynamically imported catalog has been registered, so this is exactly the moment
     * Chinese becomes renderable.
     *
     * A fixed 500 ms sleep stood here first and was flaky in the way that wastes the most time: it
     * passed twice and then failed on `session-transcript`, which looks like a missing translation
     * and is really the catalog import losing a race under parallel workers.
     */
    await page.waitForFunction(() => document.documentElement.lang === "zh-CN", null, { timeout: 10_000 });
    await page.screenshot({ path: `screenshots/zh-${id}.png`, fullPage: false });

    const text = await page.locator("body").innerText();
    // At least one CJK ideograph anywhere on the page. Deliberately weak: which strings a given
    // scenario shows is not this test's business, only that Chinese arrived at all.
    expect(text, `no CJK rendered in ${id}`).toMatch(/[一-鿿]/);
  });
}
