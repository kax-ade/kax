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
    const rows = dialog.getByRole("listitem");
    await expect(rows).toHaveCount(3);
    // A row is the program and its release, its folder, and its PID -- not one run-on line.
    await expect(rows.first()).toContainText("claude");
    await expect(rows.first()).toContainText("v2.1.280");
    await expect(rows.first()).toContainText("PID 2008");
    await expect(dialog).toContainText("including ones CADRE did not start");
    // The row's layout, not only its text: the PID badge sits at the right of the name and folder,
    // the folder under the name, and nothing scrolls sideways inside the list.
    const geometry = await rows.first().evaluate((row) => {
      const box = (selector: string) => row.querySelector(selector)!.getBoundingClientRect();
      const list = row.closest('[role="list"]')!;
      return {
        title: box('[data-slot="item-title"]'), folder: box('[data-slot="item-description"]'),
        badge: box('[data-slot="item-actions"]'), listScroll: list.scrollWidth, listClient: list.clientWidth,
      };
    });
    expect(geometry.folder.top).toBeGreaterThanOrEqual(geometry.title.bottom - 1);
    expect(geometry.badge.left).toBeGreaterThanOrEqual(Math.max(geometry.title.right, geometry.folder.right) - 1);
    expect(geometry.listScroll).toBeLessThanOrEqual(geometry.listClient + 1);
    const bounds = await dialog.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }));
    expect(bounds.scroll).toBeLessThanOrEqual(bounds.client + 1);
    // Each row carries the agent's icon. Waited for, not assumed: an <img> still loading draws nothing,
    // and a screenshot taken a moment too early shows rows with an empty gap where the icon belongs.
    await expect(dialog.locator("[data-provider-icon]")).toHaveCount(3);
    await dialog.locator("img[data-provider-icon]").evaluateAll((icons) =>
      Promise.all(icons.map((icon) => (icon as HTMLImageElement).decode())));
    await page.screenshot({ path: `test-results/provider-cli-update-${width}.png` });

    await dialog.getByRole("button", { name: "Close and update", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Claude updated. Closed 3 process(es).")).toBeVisible();
  });
}
