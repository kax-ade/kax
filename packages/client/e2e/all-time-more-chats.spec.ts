import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("all time is selected by default and includes months-old chats", async ({ page }) => {
  await gotoScenario(page, "sidebar-all-time-default");
  await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toBeVisible();
  await page.getByLabel("Switch machine").click();
  await expect(page.getByRole("menuitemradio", { name: "All time", exact: true })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio", { name: "show Travel Laptop" }).click();
  await expect(page.getByRole("button", { name: /^open session Port the CLI smoke test/ })).toBeVisible();
  await expect(page.getByText("No sessions in the last 7 days")).toHaveCount(0);
});

test("more chats shows only dots until hover, without a project chevron", async ({ page }) => {
  await gotoScenario(page, "sidebar-load-more");
  const more = page.locator("[data-more-chats]").first();
  await expect(more).toBeVisible();
  await expect(more).toHaveAccessibleName(/show \d+ more chats in/);
  await expect(more.locator("svg")).toHaveCount(0);
  await expect(more.locator("[data-more-chats-rest]")).toBeVisible();
  await expect(more.locator("[data-more-chats-rest]")).toHaveText("...");
  await expect(more.locator("[data-more-chats-label]")).toBeHidden();
  const before = await more.boundingBox();
  await page.screenshot({ path: "screenshots/more-chats-rest.png", animations: "disabled" });
  await more.hover();
  await expect(more.locator("[data-more-chats-rest]")).toBeHidden();
  await expect(more.locator("[data-more-chats-label]")).toBeVisible();
  await expect(more.locator("[data-more-chats-label]")).toHaveText(/\d+ more chats/);
  const after = await more.boundingBox();
  expect(after).toEqual(before);
  await page.screenshot({ path: "screenshots/more-chats-hover.png", animations: "disabled" });
  await page.mouse.move(500, 20);
  await expect(more.locator("[data-more-chats-label]")).toBeHidden();
  const group = more.locator("..");
  const rows = group.getByRole("button", { name: /^open session / });
  const count = await rows.count();
  await more.focus();
  await expect(more).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => rows.count()).toBeGreaterThan(count);
  await expect(rows.nth(count)).toBeFocused();
});
