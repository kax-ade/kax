import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  test(`Codex daemon restart confirms and cancels at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "machine-settings-providers-codex-file");
    const restart = page.getByRole("button", { name: "Restart Codex app-server daemon", exact: true });
    await expect(restart).toBeEnabled();
    await restart.click();
    const dialog = page.getByRole("dialog", { name: "Restart Codex app-server daemon", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Active turns on that daemon may be interrupted");
    const bounds = await dialog.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }));
    expect(bounds.scroll).toBeLessThanOrEqual(bounds.client + 1);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(restart).toBeFocused();
  });
}
