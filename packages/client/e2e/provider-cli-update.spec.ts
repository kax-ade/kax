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
    // Which chats the update stops, named, so the reader knows which conversation is interrupted
    // (#1371) -- a list of its own beside the process list.
    await expect(dialog.getByRole("list", { name: "CADRE chats using Claude that will be stopped" }).getByRole("listitem")).toHaveCount(2);
    const rows = dialog.getByRole("list", { name: /processes will be closed/ }).getByRole("listitem");
    await expect(rows).toHaveCount(4);
    // One line per process: the program and its release, the folder it works in, and its PID.
    await expect(rows.first()).toContainText("claude");
    await expect(rows.first()).toContainText("v2.1.280");
    await expect(rows.first()).toContainText("/home/ada/src/atlas");
    await expect(rows.first()).toContainText("PID 2008");
    await expect(rows.nth(2)).toContainText("folder unknown");
    await expect(dialog).toContainText("including ones CADRE did not start");
    // The row's layout, not only its text: name, folder and PID badge share one line, left to right,
    // even for the long folder (which truncates), and nothing scrolls sideways inside the list.
    const geometry = await rows.nth(1).evaluate((row) => {
      const box = (selector: string) => row.querySelector(selector)!.getBoundingClientRect();
      const list = row.closest('[role="list"]')!;
      return {
        row: row.getBoundingClientRect(), icon: box("[data-provider-icon]"), folder: box('[data-slot="process-cwd"]'),
        badge: box('[data-slot="item-actions"]'), listScroll: list.scrollWidth, listClient: list.clientWidth,
      };
    });
    const middle = (b: { top: number; bottom: number }) => (b.top + b.bottom) / 2;
    for (const part of [geometry.icon, geometry.folder, geometry.badge]) {
      expect(Math.abs(middle(part) - middle(geometry.row))).toBeLessThanOrEqual(2);
    }
    expect(geometry.row.height).toBeLessThanOrEqual(40);
    expect(geometry.folder.left).toBeGreaterThanOrEqual(geometry.icon.right - 1);
    expect(geometry.badge.left).toBeGreaterThanOrEqual(geometry.folder.right - 1);
    // And a long program name truncates instead of pushing the PID out of the list.
    const long = await rows.nth(3).evaluate((row) => ({
      row: row.getBoundingClientRect(), badge: row.querySelector('[data-slot="item-actions"]')!.getBoundingClientRect(),
    }));
    expect(long.row.height).toBeLessThanOrEqual(40);
    expect(long.badge.right).toBeLessThanOrEqual(long.row.right + 1);
    expect(geometry.listScroll).toBeLessThanOrEqual(geometry.listClient + 1);
    const bounds = await dialog.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }));
    expect(bounds.scroll).toBeLessThanOrEqual(bounds.client + 1);
    // Each row carries the agent's icon. Waited for, not assumed: an <img> still loading draws nothing,
    // and a screenshot taken a moment too early shows rows with an empty gap where the icon belongs.
    await expect(dialog.locator("[data-provider-icon]")).toHaveCount(4);
    await dialog.locator("img[data-provider-icon]").evaluateAll((icons) =>
      Promise.all(icons.map((icon) => (icon as HTMLImageElement).decode())));
    await page.screenshot({ path: `test-results/provider-cli-update-${width}.png` });

    await dialog.getByRole("button", { name: "Close and update", exact: true }).click();
    // The dialog stays and shows the command's output as it streams, then the outcome.
    const progress = page.getByRole("dialog");
    const log = progress.getByRole("log", { name: "Update output" });
    await expect(log).toContainText("Checking for updates to latest version...");
    await expect(log).toContainText("Successfully updated from 2.1.280 to version 2.1.290");
    await expect(progress.getByText("Claude updated. Closed 4 process(es).")).toBeVisible();
    await page.screenshot({ path: `test-results/provider-cli-update-output-${width}.png` });
    await progress.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
}
