import { mkdirSync } from "node:fs";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("workspace archives section renders storage modes, quota, and archived sessions", async ({ page }) => {
  mkdirSync("screenshots", { recursive: true });
  await page.setViewportSize({ width: 1080, height: 860 });
  await gotoScenario(page, "workspace-archives");

  await expect(page.locator("[data-workspace-section='archives']")).toBeVisible();
  await expect(page.getByText("Session storage mode")).toBeVisible();
  await expect(page.getByText("sess-durable-raw-01")).toBeVisible();
  await expect(page.getByText("sess-decommissioned-02")).toBeVisible();

  // Capture screenshot for visual verification of the new GUI section.
  await page.screenshot({ path: "screenshots/workspace-archives.png", animations: "disabled" });
});
