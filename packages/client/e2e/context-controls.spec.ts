import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("context controls show measured limits, stale and unknown states, and acknowledge only dispatch", async ({ page }) => {
  await gotoScenario(page, "session-context-controls");
  const panel = page.getByTestId("context-controls");
  await expect(panel).toContainText("Limits have not been read");
  await panel.getByRole("button", { name: "Refresh limits" }).click();
  await expect(panel).toContainText("37% used");
  await expect(panel).toContainText("Weekly limit");
  await expect(panel).toContainText("Unknown usage");
  await expect(panel).toContainText("Last reading is stale");
  await panel.getByRole("button", { name: "Compact now" }).click();
  await expect(panel).toContainText("Compaction requested");
  await page.screenshot({ path: "screenshots/context-controls.png", fullPage: true });
});

test("composer context controls use correlated native-operation requests", async ({ page }) => {
  await gotoScenario(page, "session-context-controls-popover");
  await page.getByRole("button", { name: "Context and provider limits", exact: true }).click();
  const panel = page.getByTestId("context-controls");
  await panel.getByRole("button", { name: "Refresh limits" }).click();
  await expect(panel).toContainText("37% used");
  await panel.getByRole("button", { name: "Compact now" }).click();
  await expect(panel).toContainText("Compaction requested");
  await page.screenshot({ path: "screenshots/context-controls-popover.png", fullPage: true });
});
