import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "en-US" });

for (const width of [1280, 720, 390]) {
  for (const delivery of [false, true]) test(`English ${delivery ? "Assistant delivery" : "Sync"} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1000 });
    await gotoScenario(page, delivery ? "buddy-gear-zero-delivery" : "buddy-gear-zero-sync");
    const iframe = page.locator(`iframe[title="${delivery ? "Gear Zero Assistant · Delivery" : "Gear Zero Sync"}"]`);
    const view = iframe.contentFrame();
    await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
    if (!delivery) await view.locator("#upload-open").click();
    await expect(view.locator("html")).toHaveAttribute("lang", "en");
    await expect(view.locator("#upload")).toBeEnabled();
    await expect(view.locator("#upload")).toHaveText(delivery ? "Deliver source and playable version" : "Review and upload");
    await expect(view.locator("#binding-name")).toHaveText("鱼塘小馆 · 云端游戏");
    await view.locator("#upload").click();
    await expect(view.locator("#overwrite-title")).toHaveText("Confirm local → cloud");
    await expect(view.locator("#overwrite-scope")).toContainText("will be deleted");
    await expect(view.locator("#overwrite-exclusions")).toContainText("credentials and recovery folders stay local");
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-${delivery ? "assistant-delivery" : "sync"}-en-${width}.png` });
    await view.getByRole("button", { name: "Back to review", exact: true }).click();
    await expect(view.locator("#overwrite-review")).toBeHidden();
  });

  test(`English Assistant claim and return at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1000 });
    await gotoScenario(page, "buddy-gear-zero-help");
    const iframe = page.locator('iframe[title="Gear Zero Assistant"]'), view = iframe.contentFrame();
    await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
    await expect(view.locator("html")).toHaveAttribute("lang", "en");
    await expect(view.locator("#page-title")).toHaveText("Find games that need your help");
    await view.getByRole("button", { name: /鱼塘小馆/ }).click();
    await view.getByRole("button", { name: "Claim room", exact: true }).click();
    await expect(view.locator("#messages")).toContainText("保留现在的角色造型");
    await expect(view.locator("#complete")).toBeDisabled();
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-assistant-en-${width}.png` });
    await view.getByRole("button", { name: "Download & open in Cadre", exact: true }).click();
    await expect(view.locator("#project-path")).toHaveText("/games/zero-help");
    await page.evaluate(() => window.__gearZeroSyncFixture?.({ helpImportId: "delivered", phase: "ready" }, false));
    await expect(view.locator("#complete")).toBeEnabled();
    await view.locator("#summary").fill("Fixed cooking and checked the playable version.");
    await view.getByRole("button", { name: "Complete & return", exact: true }).click();
    await expect(view.locator("#status")).toContainText("Completed and returned");
  });
}

for (const width of [1280, 720]) test(`English download destination at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1000 });
  await gotoScenario(page, "buddy-gear-zero-sync");
  const iframe = page.locator('iframe[title="Gear Zero Sync"]'), view = iframe.contentFrame();
  await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
  await view.locator("#cloud-open").click();
  await view.locator("#cloud-games").selectOption("game_cloud_pond");
  await expect(view.locator("#configuration")).toBeHidden();
  await expect(view.locator("#cloud-new")).toBeChecked();
  await view.getByLabel("Subfolder name", { exact: true }).fill("local-game");
  await expect(view.locator("#cloud-target")).toContainText("local-game");
  await view.locator("#cloud-current").check();
  await expect(view.locator("#cloud-name-wrap")).toBeHidden();
  expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await view.locator("#cloud-target").scrollIntoViewIfNeeded();
  await iframe.screenshot({ path: `screenshots/gear-zero-direct-picker-en-${width}.png` });
});
