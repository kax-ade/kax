import { openPluginEditor } from "./_plugin-menu.js";
import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { SCENARIO_IDS } from "../src/scenarios/registry";
import { gotoScenario } from "./_ready";

test.beforeAll(() => {
  mkdirSync("screenshots", { recursive: true });
});

/**
 * Wait for every plugin's artwork to stop changing.
 *
 * A roster entry draws from one of three sources (`components/pluginIcon.tsx`): the glyph its
 * manifest names, which is art this build already ships and paints immediately; the package's own
 * icon file, a `blob:` image minted a tick or two after first paint from bytes `readPluginAsset`
 * fetches; or a fallback for the contribution kind. Only the middle one arrives late, so that is the
 * only one worth waiting for -- and it is `data-cadre-icon="pending"` until it resolves either way.
 *
 * Waiting for a `blob:` image instead would hang on every scenario whose packages name a glyph,
 * which is most of them: the bundled roster sets no `iconFile` at all.
 */
async function settlePluginIcons(page: Page): Promise<void> {
  await expect(page.locator('[data-cadre-icon="pending"]')).toHaveCount(0);
}

for (const id of SCENARIO_IDS) {
  test(`captures ${id}`, async ({ page }) => {
    await gotoScenario(page, id);
    await settlePluginIcons(page);
    // The notices arrive as their own chunk after the scenario's click; photograph the text, not "Loading...".
    if (id === "settings-about-notices") await page.getByLabel("third-party notices").waitFor();
    // Chat images read asynchronously; photograph the images, not their loading tiles.
    await expect(page.locator("[data-chat-image=loading]")).toHaveCount(0);
    await page.screenshot({ path: `screenshots/${id}.png`, fullPage: false });
    if (id === "chat-images" || id === "chat-images-dark") {
      await page.locator("[data-turn-summary-section=images] [data-chat-image=ready] button:not([data-chat-image-panel])").nth(1).click();
      await page.locator("[data-lightbox-image]").waitFor();
      await page.screenshot({ path: `screenshots/${id}-lightbox.png`, fullPage: false });
    }
    if (id === "buddy-chat-images") {
      const tile = page.locator("[data-turn-summary-section=images] [data-chat-image=ready]").nth(1);
      await tile.hover();
      await page.screenshot({ path: `screenshots/${id}-hover.png`, fullPage: false });
      await tile.locator("[data-chat-image-panel]").click();
      await page.locator("[data-image-pane-img]").waitFor();
      await page.screenshot({ path: `screenshots/${id}-panel.png`, fullPage: false });
    }
    if (id === "plugin-sidebar-standalone") {
      await openPluginEditor(page, "2D Asset Studio");
      await page.locator('iframe[title="2D Asset Studio"]').contentFrame().getByLabel("Pixel canvas", { exact: true }).waitFor();
      await page.screenshot({ path: `screenshots/${id}-opened.png`, fullPage: false });
    }
    if (id === "buddy-godot-play-project") {
      await openPluginEditor(page, "Godot Play");
      await page.locator('iframe[title="Godot Play"]').contentFrame().getByRole("button", { name: "▶ 运行", exact: true }).waitFor();
      await page.screenshot({ path: `screenshots/${id}-opened.png`, fullPage: false });
    }
    if (id.startsWith("plugin-store-")) {
      await page.setViewportSize({ width: 720, height: 800 });
      await page.screenshot({ path: `screenshots/${id}-narrow.png`, fullPage: false });
    }
  });
}

for (const mode of ['light', 'dark']) for (const width of [1920, 800]) {
  test(`captures 2d-studio-${mode}-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await gotoScenario(page, 'plugin-sidebar-standalone', { query: { mode } });
    await openPluginEditor(page, "2D Asset Studio");
    const view = page.locator('iframe[title="2D Asset Studio"]').contentFrame();
    await view.getByLabel('Pixel canvas', { exact: true }).waitFor();
    await page.screenshot({ path: `screenshots/2d-studio-${mode}-${width}.png` });
    if (width === 800) {
      await view.getByRole('button', { name: 'AI & History', exact: true }).click();
      await page.screenshot({ path: `screenshots/2d-studio-${mode}-${width}-drawer.png` });
    }
  });
}

/*
  The Summary card (#1031) in both themes, each at the width that poses its rule: wide pinned at
  1440, narrow as a popover (the scenario's own 760px pane), and multi-panel at 2400 so that each pane
  is *above* the breakpoint and it is the second pane alone that keeps both cards hidden.
*/
for (const mode of ["light", "dark"]) for (const [id, width] of [
  ["session-summary-card-wide", 1440],
  ["session-summary-card-narrow", 1280],
  ["session-summary-card-multi", 2400],
] as const) {
  test(`captures ${id}-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoScenario(page, id, { query: { mode } });
    await page.screenshot({ path: `screenshots/${id}-${mode}.png`, fullPage: false });
  });
}

/*
  The card's **git** sections (#1063), in both themes: the section list itself, and the two ways a
  diff opens beside the chat - a commit from the branch's history, and one file's uncommitted
  changes. Each of these is a workbench scenario with the card behind the header toggle, so the
  capture opens it first (`e2e/_summary.ts` does the same for the specs).
*/
for (const mode of ["light", "dark"]) for (const id of ["buddy-git-summary", "buddy-git-commit-review", "buddy-git-change-review"] as const) {
  test(`captures ${id}-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await gotoScenario(page, id, { query: { mode } });
    /*
      What the shot is *of* differs by scenario, and asserting the wrong one is how a capture run
      comes back red over a page that is exactly right: the summary shot is of the card, the two
      review shots are of the diff the card opened in the right panel - where the card itself is
      behind the toggle again because the click that opened the diff left focus there.
    */
    const wanted =
      id === "buddy-git-summary"
        ? "[data-testid='summary-card']"
        : "[data-cadre-review-pane] [data-review-file]";
    await expect(page.locator(wanted).first()).toBeVisible();
    await page.screenshot({ path: `screenshots/${id}-${mode}.png`, fullPage: false });
  });
}

/**
 * The transcript's time line in both themes and both languages (#1062).
 *
 * The four captures exist because each covers something the others cannot: the clock and the weekday
 * come from `Intl`, the `Yesterday` word comes from the catalog, and the *date* branch is the one
 * whose convention differs most between en and zh-CN ("Sep 27" against "9月27日") — which is the
 * whole reason `Intl` is handed the locale explicitly rather than left to read the host's.
 */
for (const mode of ["light", "dark"]) {
  test(`captures session-time-separators-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "session-time-separators", { query: { mode } });
    await page.screenshot({ path: `screenshots/session-time-separators-${mode}.png` });
  });
}

test.describe("the time line in Chinese", () => {
  test.use({ locale: "zh-CN" });

  test("captures session-time-separators-zh", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "session-time-separators");
    // The catalog is a dynamic import, so the page is ready before it lands. Waiting on a *word*
    // rather than on a tick is what makes this a capture of the Chinese UI: screenshotting on the
    // scenario's ready flag alone photographs English with a Chinese locale set, which is exactly
    // the kind of pass that looks fine and checks nothing.
    await expect(page.locator("[data-cadre-time-divider]", { hasText: "昨天" }).first()).toBeVisible();
    await page.screenshot({ path: "screenshots/session-time-separators-zh.png" });
  });
});

for (const mode of ["light", "dark"]) {
  test(`captures plugin-tab-waiting-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "plugin-sidebar-standalone", { query: { mode } });
    await openPluginEditor(page, "2D Asset Studio");
    await expect(page.locator('[data-cadre-plugin-pane] iframe[title="2D Asset Studio"]')).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.setMachineOnline(false));
    await expect(page.locator('[data-cadre-plugin-placeholder="waiting"]')).toBeVisible();
    await page.screenshot({ path: `screenshots/plugin-tab-waiting-${mode}.png` });
  });

  test(`captures plugin-tab-gone-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "buddy-plugin-pane-open", { query: { mode } });
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await page.evaluate(() => window.__cadreWorkbench!.endSession("session-editor"));
    await expect(page.locator('[data-cadre-plugin-placeholder="gone"]')).toBeVisible();
    await page.screenshot({ path: `screenshots/plugin-tab-gone-${mode}.png` });
  });
}

for (const mode of ["light", "dark"]) for (const width of [1280, 720]) {
  test(`captures plugin-polish-${mode}-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1100 });
    await gotoScenario(page, "plugin-store-installed", { query: { mode } });
    await settlePluginIcons(page);
    await page.screenshot({ path: `screenshots/plugin-polish-${mode}-${width}.png` });
  });
}
