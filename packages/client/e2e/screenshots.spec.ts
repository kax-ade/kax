import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { SCENARIO_IDS } from "../src/scenarios/registry";
import { gotoScenario } from "./_ready";

test.beforeAll(() => {
  mkdirSync("screenshots", { recursive: true });
});

/**
 * A Store scenario that lists packages draws each one's artwork as a `blob:` image minted from the
 * bytes `readPluginAsset` reads (`components/pluginIcon.tsx`), a tick or two after first paint; a
 * capture taken before that shows the Lucide fallback glyph and not what a reader sees. The remote
 * scenario lists nothing, so it has nothing to wait for.
 */
async function settlePluginIcons(page: Page, id: string): Promise<void> {
  if (!id.startsWith("plugin-store-") || id === "plugin-store-remote-unavailable") return;
  await page.locator('img[data-testid="plugin-icon-image"][src^="blob:"]').first().waitFor();
}

for (const id of SCENARIO_IDS) {
  test(`captures ${id}`, async ({ page }) => {
    await gotoScenario(page, id);
    await settlePluginIcons(page, id);
    await page.screenshot({ path: `screenshots/${id}.png`, fullPage: false });
    if (id === "plugin-sidebar-standalone") {
      await page.getByRole("region", { name: "Plugins", exact: true }).getByRole("button", { name: "Open 2D Asset Studio", exact: true }).click();
      await page.locator('iframe[title="2D Asset Studio"]').contentFrame().getByLabel("Pixel canvas", { exact: true }).waitFor();
      await page.screenshot({ path: `screenshots/${id}-opened.png`, fullPage: false });
    }
    if (id === "buddy-godot-play-project") {
      await page.getByRole("region", { name: "Plugins", exact: true }).getByRole("button", { name: "Open Godot Play", exact: true }).click();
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
    await page.getByRole('region', { name: 'Plugins', exact: true }).getByRole('button', { name: 'Open 2D Asset Studio', exact: true }).click();
    const view = page.locator('iframe[title="2D Asset Studio"]').contentFrame();
    await view.getByLabel('Pixel canvas', { exact: true }).waitFor();
    await page.screenshot({ path: `screenshots/2d-studio-${mode}-${width}.png` });
    if (width === 800) {
      await view.getByRole('button', { name: 'AI & History', exact: true }).click();
      await page.screenshot({ path: `screenshots/2d-studio-${mode}-${width}-drawer.png` });
    }
  });
}

for (const mode of ["light", "dark"]) {
  test(`captures plugin-tab-waiting-${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, "plugin-sidebar-standalone", { query: { mode } });
    await page.getByRole("region", { name: "Plugins", exact: true }).getByRole("button", { name: "Open 2D Asset Studio", exact: true }).click();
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
    await settlePluginIcons(page, "plugin-store-installed");
    await page.screenshot({ path: `screenshots/plugin-polish-${mode}-${width}.png` });
  });
}
