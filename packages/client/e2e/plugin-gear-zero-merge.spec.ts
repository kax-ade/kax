import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// The real bundled frame and host bridge use the named in-memory daemon fixture.
for (const width of [1280, 720]) test(`cloud merge review applies and undoes with separate consent at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1050 });
  await gotoScenario(page, "buddy-gear-zero-sync");
  const iframe = page.locator('iframe[title="Gear Zero Sync"]');
  const view = iframe.contentFrame();
  await view.locator("#upload-open").click();
  await iframe.evaluate((element, width) => element.style.setProperty("width", `${width}px`, "important"), width);
  await view.locator("#merge").click();
  await expect(view.locator("#merge-summary")).toHaveText("Added 1 · Modified 1 · Deleted 1");
  expect(await page.evaluate(() => window.__gearZeroMergeCalls!.map(call => call.method))).toEqual(["task.start"]);
  await view.getByText("View merge files", { exact: true }).click();
  await expect(view.locator("#merge-files")).toContainText("<img src=x>.txt");
  await expect(view.locator("#merge-files img")).toHaveCount(0);
  await view.locator("#merge-apply").click();
  await expect(view.locator("#overwrite-title")).toHaveText("Confirm local merge");
  await expect(view.locator("#overwrite-exclusions")).toContainText("fixture-owner");
  await view.locator("#overwrite-cancel").click();
  expect(await page.evaluate(() => window.__gearZeroMergeCalls!.length)).toBe(1);
  await view.locator("#merge-apply").click();
  await view.locator("#overwrite-confirm").click();
  await expect(view.locator("#merge-undo")).toBeVisible();
  await view.locator("#merge-review").scrollIntoViewIfNeeded();
  expect(await view.locator("main").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await iframe.screenshot({ path: `screenshots/gear-zero-merge-${width}.png` });
  await view.locator("#merge-undo").click();
  await expect(view.locator("#overwrite-title")).toHaveText("Confirm undo merge");
  expect(await page.evaluate(() => window.__gearZeroMergeCalls!.map(call => call.method))).toEqual(["task.start", "merge.apply"]);
  await view.locator("#overwrite-confirm").click();
  await expect(view.locator("#merge-undo")).toBeHidden();
  expect(await page.evaluate(() => window.__gearZeroMergeCalls!.map(call => call.method))).toEqual(["task.start", "merge.apply", "merge.undo"]);
});
