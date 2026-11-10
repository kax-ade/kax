import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import type { Page } from "@playwright/test";

async function setup(page: Page, theme = "light") {
  await gotoScenario(page, `buddy-gear-zero-message-coins-${theme}`);
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await page.getByText("Message coins", { exact: true }).click();
  await page.getByLabel("Review message coins on Send").check();
  return page.getByPlaceholder(/Type a message/);
}
for (const theme of ["light", "dark"]) test(`reviewed composer Send waits for exact native acceptance (${theme})`, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const field = await setup(page, theme);
  await page.getByLabel("Proposed coins per message").fill("50");
  const text = "Draw a forest with fifty coins. Exact last words.";
  await field.fill(text);
  await field.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Review message coins");
  await expect(dialog).toContainText(text);
  await expect(dialog).toContainText("owner-account");
  await expect(dialog).toContainText("Balance read: 100 coins");
  expect(await page.evaluate(() => window.__messageCoinsFixture!.submissions)).toEqual([]);
  await page.screenshot({ path: `/tmp/cadre-message-coins-review-${theme}.png` });
  await dialog.getByRole("button", { name: "Send with message allowance", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Funding paused; 1 unresolved deliveries" })).toBeVisible();
  expect(await page.evaluate(() => window.__messageCoinsFixture!.submissions)).toEqual([text]);
  await page.evaluate(() => window.__messageCoinsFixture!.accept());
  await expect(page.getByText("Accepted message; 0 unresolved deliveries.", { exact: false })).toBeVisible();
  await page.evaluate(() => window.__messageCoinsFixture!.propose("fifty coins", 75));
  await expect(page.getByText(/Spoken proposal:/)).toContainText("75 coins");
  expect(await page.evaluate(() => window.__messageCoinsFixture!.confirms)).toBe(1);
  await page.getByRole("button", { name: "Review spoken grant" }).click();
  await expect(dialog).toContainText("Exact quoted words:");
  await expect(dialog).toContainText("fifty coins");
  await dialog.getByRole("button", { name: "Set message allowance", exact: true }).click();
  expect(await page.evaluate(() => window.__messageCoinsFixture!.confirms)).toBe(2);
  await page.screenshot({ path: `/tmp/cadre-message-coins-accepted-${theme}.png` });
});

test("narrow cancelled review retains exact text and requires an explicit ordinary Send", async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 932 });
  const field = await setup(page);
  await page.getByLabel("Proposed coins per message").fill("50");
  const text = "Retain this exact draft after cancellation.";
  await field.fill(text); await field.press("Enter");
  await page.getByRole("dialog").getByRole("button", { name: "Don't allow", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Review cancelled");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("pre").filter({ hasText: text })).toHaveText(text);
  expect(await page.evaluate(() => window.__messageCoinsFixture!.submissions)).toEqual([]);
  await expect(page.getByRole("button", { name: "Send without a message grant" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "/tmp/cadre-message-coins-narrow-cancel.png" });
});

test("an uncertain zero-coin Send is submitted once and offers inspection", async ({ page }) => {
  const field = await setup(page);
  await page.evaluate(() => { window.__messageCoinsFixture!.uncertain = true; });
  await field.fill("Exact zero-budget native receipt"); await field.press("Enter");
  await expect(page.getByRole("alert")).toContainText("submission result is uncertain");
  expect(await page.evaluate(() => window.__messageCoinsFixture!.confirms)).toBe(1);
  expect(await page.evaluate(() => window.__messageCoinsFixture!.submissions)).toEqual(["Exact zero-budget native receipt"]);
  await expect(page.getByRole("button", { name: "Send without a message grant" })).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
