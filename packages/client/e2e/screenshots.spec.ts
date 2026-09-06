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
      await page.getByRole("region", { name: "Plugins", exact: true }).getByRole("button", { name: "Open Pixel Studio", exact: true }).click();
      await page.locator('iframe[title="Pixel Studio"]').contentFrame().getByLabel("Pixel canvas", { exact: true }).waitFor();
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
