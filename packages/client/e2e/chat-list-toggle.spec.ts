/**
 * One chat-list toggle, where the column's edge is (frameless design, 2026-10-27, §6.1): in the
 * list's head row, above the machine selector (owner, 2026-10-28), while the list is shown; before
 * the title or the first tab while it is hidden.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

async function visibleToggles(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-session-sidebar-toggle]")]
      .filter((el) => el.getBoundingClientRect().width > 0)
      .map((el) => el.getAttribute("data-session-sidebar-toggle")!));
}

test("list shown: one toggle, in the head row above the machine selector", async ({ page }) => {
  await gotoScenario(page, "workbench-shell");
  expect(await visibleToggles(page)).toEqual(["sidebar"]);
  const toggle = await page.locator("[data-session-sidebar-toggle=sidebar]").boundingBox();
  const head = await page.locator("[data-sidebar-head]").boundingBox();
  const selector = await page.getByRole("button", { name: "Switch machine" }).boundingBox();
  expect(toggle!.y).toBeGreaterThanOrEqual(head!.y - 1);
  expect(toggle!.y + toggle!.height).toBeLessThanOrEqual(head!.y + head!.height + 1);
  expect(toggle!.y + toggle!.height).toBeLessThanOrEqual(selector!.y + 1);
});

test("list hidden in workbench mode: one toggle, left of the first tab", async ({ page }) => {
  await gotoScenario(page, "workbench-session-sidebar-hidden");
  expect(await visibleToggles(page)).toEqual(["strip"]);
  const toggle = await page.locator("[data-session-sidebar-toggle=strip]").boundingBox();
  const tab = await page.locator(".part.editor .tabs-container > .tab").first().boundingBox();
  expect(toggle!.x + toggle!.width).toBeLessThanOrEqual(tab!.x + 1);
});

test("list hidden in buddy mode: one toggle, left of the session title", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  await page.locator("[data-session-sidebar-toggle=sidebar]").click();
  await expect.poll(() => visibleToggles(page)).toEqual(["strip"]);
  const toggle = await page.locator("[data-session-sidebar-toggle=strip]").boundingBox();
  const title = await page.locator(".cadre-session-titlebar [data-session-title]").boundingBox();
  expect(toggle!.x + toggle!.width).toBeLessThanOrEqual(title!.x + 1);
  expect(Math.abs((toggle!.y + toggle!.height / 2) - (title!.y + title!.height / 2))).toBeLessThanOrEqual(3);
});

test("list hidden with a split: only the leftmost group's strip carries it", async ({ page }) => {
  await page.setViewportSize({ width: 1900, height: 800 });
  await gotoScenario(page, "buddy-split");
  await page.locator("[data-session-sidebar-toggle=sidebar]").click();
  await expect.poll(() => visibleToggles(page)).toEqual(["strip"]);
  const leads = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".cadre-strip-lead")].map((el) => el.getBoundingClientRect().x));
  const groups = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".part.editor .editor-group-container")].map((el) => el.getBoundingClientRect().x));
  expect(leads).toEqual([Math.min(...groups)]);
});

test("rail and list both collapsed: the strip toggle still brings the list back", async ({ page }) => {
  await gotoScenario(page, "workbench-rail-and-list-hidden");
  await page.locator("[data-session-sidebar-toggle=strip]").click();
  await expect(page.locator("[data-session-sidebar-frame]")).toBeVisible();
  expect(await visibleToggles(page)).toEqual(["sidebar"]);
});
