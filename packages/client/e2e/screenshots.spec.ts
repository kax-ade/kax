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
    if (id.startsWith("plugin-store-")) {
      await page.setViewportSize({ width: 720, height: 800 });
      await page.screenshot({ path: `screenshots/${id}-narrow.png`, fullPage: false });
    }
  });
}
