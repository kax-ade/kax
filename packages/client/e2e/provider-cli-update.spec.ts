import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * Update Claude lists what it will close before it closes anything, and the list fits the dialog
 * at a phone's width as well as a desktop's.
 */
for (const width of [390, 1280]) {
  test(`Update Claude confirms every process it will close at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "machine-settings-providers-cli-update");
    await page.getByRole("button", { name: "Update Claude", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Update Claude", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("/home/ada/.local/bin/claude update");
    await expect(dialog).toContainText("2 CADRE chats using Claude will be stopped");
    await expect(dialog.getByRole("listitem")).toHaveCount(3);
    await expect(dialog).toContainText("including ones CADRE did not start");
    const bounds = await dialog.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }));
    expect(bounds.scroll).toBeLessThanOrEqual(bounds.client + 1);
    await page.screenshot({ path: `test-results/provider-cli-update-${width}.png` });

    await dialog.getByRole("button", { name: "Close and update", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Claude updated. Closed 3 process(es).")).toBeVisible();
  });
}
