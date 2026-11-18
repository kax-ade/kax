import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * Nothing in a tool card scrolls: the wheel over an open card moves the transcript (#1064).
 *
 * The card's output used to be `max-h-64 overflow-y-auto`, and that inner box caught the wheel before
 * the transcript did. The owner's acceptance test is the gesture itself, so this dispatches real wheel
 * events over an open card and measures both sides: the transcript moved, and no box inside a card did.
 */

/** Every element inside an open tool card whose computed `overflow-y` makes it a scroll container. */
async function innerScrollers(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-tool-card], [data-tool-card] *")]
      .filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY))
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`),
  );
}

test("a wheel over an open tool card scrolls the transcript, not the card", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  // Unfold the long output too, so the page is at its tallest and the card is at its largest.
  await page.locator('[data-tool-call="exec_command"] [data-tool-output-toggle]').click();
  const viewport = page.locator("[data-transcript-viewport]");
  const output = page.locator('[data-tool-call="exec_command"] [data-tool-output]');
  await output.scrollIntoViewIfNeeded();
  /*
    Which way there is room, measured *after* the card is where the wheel will land on it. The
    transcript's total range says nothing about this: `scrollIntoViewIfNeeded` can leave the card at
    the bottom of the pane, where downward room is zero and a correct implementation cannot oblige.
  */
  const room = await viewport.evaluate((el) => ({ up: el.scrollTop, down: el.scrollHeight - el.clientHeight - el.scrollTop }));
  const delta = room.up > room.down ? -120 : 120;
  expect(Math.max(room.up, room.down)).toBeGreaterThan(200);
  const before = await viewport.evaluate((el) => el.scrollTop);
  const box = (await output.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 40));
  for (let i = 0; i < 3; i += 1) await page.mouse.wheel(0, delta);

  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).not.toBe(before);
  const moved = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-tool-card], [data-tool-card] *")].filter((el) => el.scrollTop !== 0).length,
  );
  expect(moved).toBe(0);
  expect(await innerScrollers(page)).toEqual([]);
});

test("no box in a tool card is a scroll container, folded or unfolded, and a 500-character line is among them", async ({ page }) => {
  await gotoScenario(page, "tool-rows");
  const longest = await page.evaluate(() =>
    Math.max(0, ...[...document.querySelectorAll("[data-tool-output]")].flatMap((el) => (el.textContent ?? "").split("\n").map((l) => l.length))),
  );
  expect(longest).toBeGreaterThan(500);
  // Folded: the long output is clipped, and nothing scrolls.
  await expect(page.locator('[data-tool-call="exec_command"] [data-tool-output-folded]')).toHaveCount(1);
  expect(await innerScrollers(page)).toEqual([]);
  // Unfolded: the same.
  await page.locator('[data-tool-call="exec_command"] [data-tool-output-toggle]').click();
  await expect(page.locator('[data-tool-call="exec_command"] [data-tool-output-folded]')).toHaveCount(0);
  expect(await innerScrollers(page)).toEqual([]);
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
  expect(await innerScrollers(page)).toEqual([]);
});
