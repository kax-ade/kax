import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** Every element inside an open tool card whose computed `overflow-y` makes it a scroll container. */
async function innerScrollers(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-tool-card], [data-tool-card] *")]
      .filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY))
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`),
  );
}

test("a wheel over long CLI output scrolls inside the output", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  const viewport = page.locator("[data-transcript-viewport]");
  const output = page.locator('[data-tool-call="exec_command"] [data-cli-output]');
  await output.scrollIntoViewIfNeeded();
  const before = await viewport.evaluate((el) => el.scrollTop);
  const box = (await output.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 40));
  await page.mouse.wheel(0, 50);
  await expect.poll(() => output.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await viewport.evaluate((el) => el.scrollTop)).toBe(before);
  await expect(output).toHaveCSS("scrollbar-width", "thin");
  await expect(output).toHaveCSS("white-space", "pre");
});

test("a closed tool row has no scroll container either", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  // The mixed group is left closed by the scenario: open it, leave its calls closed, and look.
  const group = page.locator('[data-tool-run-grouped] > button[data-tool-toggle="false"]').first();
  if (await group.count() > 0) await group.click();
  const closedRows = page.locator('[data-tool-call]:has(button[data-tool-toggle="false"])');
  expect(await closedRows.count()).toBeGreaterThan(0);
  const scrollers = await closedRows.evaluateAll((rows) =>
    rows.flatMap((row) => [row, ...row.querySelectorAll<HTMLElement>("*")]).filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY)).length,
  );
  expect(scrollers).toBe(0);
});

test("an inline diff in a tool card scrolls sideways at most, never vertically", async ({ page }) => {
  await gotoScenario(page, "buddy-tool-inline-diff-dark");
  const diff = page.locator("[data-tool-diff] [data-diff-block]").first();
  await expect(diff).toBeVisible();
  // A diff is code: it keeps its sideways scroll for a line wider than the block (see DiffBlock.tsx),
  // but `overflow-x: auto` alone would compute `overflow-y: auto` and catch the wheel.
  const overflow = await diff.evaluate((el) => ({ x: getComputedStyle(el).overflowX, y: getComputedStyle(el).overflowY }));
  expect(overflow).toEqual({ x: "auto", y: "hidden" });
  await expect(diff).toHaveCSS("scrollbar-width", "thin");
  expect(await innerScrollers(page)).toEqual([]);
});
