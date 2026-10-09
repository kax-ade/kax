import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

declare global {
  interface Window { __cadreRoundReads?: { roundId?: string; cursor?: string }[] }
}

test("all dots load from the index, with no detail requests and folded conversations", async ({ page }) => {
  await gotoScenario(page, "session-rounds-lazy");
  await expect(page.locator("[data-round-dot]")).toHaveCount(40);
  await expect(page.locator("[data-round]")).toHaveCount(12);
  expect(await page.evaluate(() => window.__cadreRoundReads?.filter((read) => read.roundId !== undefined))).toEqual([]);
  await expect(page.locator("[data-round-header] > button[aria-expanded=true]")).toHaveCount(0);
  await expect(page.locator("[data-round-header] > button[aria-expanded=false]")).toHaveCount(12);
  await expect(page.getByText("Final answer 40", { exact: false }).first()).toBeVisible();
  await page.screenshot({ path: "screenshots/session-rounds-lazy.png" });
});

test("the first dot mounts a bounded group and expansion fetches only that round", async ({ page }) => {
  await gotoScenario(page, "session-rounds-lazy");
  await expect(page.locator("[data-round-dot]")).toHaveCount(40);
  await page.locator("[data-round-dot]").first().click();
  const round = page.locator('[data-round="indexed-0"]');
  await expect(round).toBeVisible();
  await expect(page.locator("[data-round]")).toHaveCount(12);
  const header = round.locator("[data-round-header] > button[aria-expanded]");
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(round.getByRole("heading", { name: "Session summary" })).toBeVisible();
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => page.evaluate(() => window.__cadreRoundReads?.filter((read) => read.roundId !== undefined))).toEqual([{ roundId: "indexed-0" }]);
  await expect(round.getByRole("button", { name: "Load earlier work" })).toBeVisible();
  await round.getByRole("button", { name: "Load earlier work" }).click();
  await expect.poll(() => page.evaluate(() => window.__cadreRoundReads?.filter((read) => read.roundId !== undefined))).toEqual([{ roundId: "indexed-0" }, { roundId: "indexed-0", cursor: "older" }]);
  await expect(round.getByRole("button", { name: "Load earlier work" })).toHaveCount(0);
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(round.getByText("Final answer 1", { exact: false }).first()).toBeVisible();
  await page.screenshot({ path: "screenshots/session-rounds-lazy-expanded.png" });
});

test("retargeted round elements continue to participate in the dot scroll spy", async ({ page }) => {
  await gotoScenario(page, "session-rounds-lazy");
  await expect(page.locator("[data-round-dot]")).toHaveCount(40);
  await page.locator("[data-round-dot]").first().click();
  await expect(page.locator('[data-round-dot-active=""][data-round-dot="indexed-0"]')).toBeVisible();
  await page.locator('[data-round-dot="indexed-4"]').click();
  await expect(page.locator('[data-round-dot-active=""][data-round-dot="indexed-4"]')).toBeVisible();
  await page.locator('[data-round-dot="indexed-39"]').click();
  await expect(page.locator('[data-round="indexed-39"]')).toBeVisible();
  await expect(page.locator('[data-round-dot-active=""][data-round-dot="indexed-39"]')).toBeVisible();
});
