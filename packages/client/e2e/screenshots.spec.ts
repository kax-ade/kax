import { mkdirSync } from "node:fs";
import { test } from "./_fixtures.js";
import { SCENARIO_IDS } from "../src/scenarios/registry";
import { gotoScenario } from "./_ready";

test.beforeAll(() => {
  mkdirSync("screenshots", { recursive: true });
});

for (const id of SCENARIO_IDS) {
  test(`captures ${id}`, async ({ page }) => {
    await gotoScenario(page, id);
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
    await page.evaluate(() => window.__cadreWorkbench!.setMachinePluginEnabled('aseprite', false));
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

for (const mode of ["light", "dark"]) for (const width of [1280, 720]) {
  test(`captures plugin-polish-${mode}-${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1100 });
    await gotoScenario(page, "plugin-store-installed", { query: { mode } });
    await page.screenshot({ path: `screenshots/plugin-polish-${mode}-${width}.png` });
  });
}
