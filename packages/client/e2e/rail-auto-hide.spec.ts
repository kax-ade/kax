/**
 * The auto-hidden workspace rail (frameless design, 2026-10-27, §6): no width, revealed as an overlay
 * by the window's left edge, never over the window controls, gone again when the pointer leaves.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const OVERLAY = "[data-rail-host=overlay]";

test("an auto-hidden rail takes no width, and the chat list starts at the shell's edge", async ({ page }) => {
  await gotoScenario(page, "workbench-rail-auto-hide");
  await expect(page.locator("[data-rail-host=pinned]")).toHaveCount(0);
  await expect(page.locator(OVERLAY)).not.toHaveAttribute("data-open", "");
  const list = await page.locator("[data-session-sidebar-frame]").boundingBox();
  expect(list!.x).toBeLessThanOrEqual(6.5);
});

test("the left edge reveals it over the chat list without moving anything", async ({ page }) => {
  await gotoScenario(page, "workbench-rail-auto-hide");
  const before = await page.locator("[data-session-sidebar-frame]").boundingBox();
  await page.mouse.move(2, 400);
  await expect(page.locator(OVERLAY)).toHaveAttribute("data-open", "");
  const after = await page.locator("[data-session-sidebar-frame]").boundingBox();
  expect(after).toEqual(before);
  // Revealed, the rail is usable: its pin is reachable and says what it will do.
  await expect(page.getByRole("button", { name: "keep workspace rail open" })).toBeVisible();

  await page.mouse.move(700, 400);
  await expect(page.locator(OVERLAY)).not.toHaveAttribute("data-open", "");
});

test("it never covers the macOS traffic lights' row", async ({ page }) => {
  await gotoScenario(page, "workbench-rail-auto-hide", { query: { windowChrome: "mac" } });
  const head = await page.locator("[data-sidebar-head]").boundingBox();
  await page.mouse.move(2, 400);
  await expect(page.locator(OVERLAY)).toHaveAttribute("data-open", "");
  const overlay = await page.locator(OVERLAY).boundingBox();
  expect(overlay!.y).toBeGreaterThanOrEqual(head!.y + head!.height - 1);
  // The traffic lights' own corner does not reveal the rail.
  await page.mouse.move(700, 400);
  await expect(page.locator(OVERLAY)).not.toHaveAttribute("data-open", "");
  await page.mouse.move(2, head!.y + 10);
  await page.waitForTimeout(200);
  await expect(page.locator(OVERLAY)).not.toHaveAttribute("data-open", "");
});

test.describe.serial("pinning", () => {
  test("the pin docks the rail back into its column", async ({ page }) => {
    await gotoScenario(page, "workbench-rail-auto-hide");
    await page.mouse.move(2, 400);
    await page.getByRole("button", { name: "keep workspace rail open" }).click();
    await expect(page.locator("[data-rail-host=pinned]")).toHaveCount(1);
    const list = await page.locator("[data-session-sidebar-frame]").boundingBox();
    expect(list!.x).toBeGreaterThan(40);
    await page.getByRole("button", { name: "auto-hide workspace rail" }).click();
    await expect(page.locator(OVERLAY)).toHaveCount(1);
  });
});
