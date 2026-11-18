import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { column, expectAligned, inputBox, panels } from "./_composer-column.js";

test("centers the group, then the conversation, as room becomes available", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoScenario(page, "session-summary-card-wide");
  const panel = page.locator("[data-summary-layout]");
  const card = page.getByTestId("summary-card");
  const toggle = page.getByTestId("summary-toggle");

  for (const [width, layout] of [[1280, "grouped"], [1600, "centered"], [1280, "grouped"]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect(panel).toHaveAttribute("data-summary-layout", layout);
    await expect(card).toHaveAttribute("data-mode", "wide");
    const col = await column(panels(page).first());
    const bounds = (await panel.boundingBox())!;
    const task = (await card.boundingBox())!;
    expect(col.right - col.left).toBeGreaterThan(760);
    expect(task.x - col.right).toBeGreaterThanOrEqual(16);
    expectAligned("composer", await inputBox(panels(page).first()), col);
    if (layout === "grouped") {
      expect(Math.abs((col.left + task.x + task.width) / 2 - (bounds.x + bounds.width / 2))).toBeLessThan(16);
    } else {
      expect(Math.abs((col.left + col.right) / 2 - (bounds.x + bounds.width / 2))).toBeLessThan(16);
    }
    await page.screenshot({ path: `screenshots/chat-layout-${layout}.png` });
  }

  const before = await column(panels(page).first());
  await toggle.click();
  await expect(card).toHaveCount(0);
  expectAligned("closed-card column", await column(panels(page).first()), before);
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(panel).toHaveAttribute("data-summary-layout", "popover");
  await expect(toggle).toHaveAttribute("data-mode", "narrow");
  await toggle.click();
  await expect(card).toHaveAttribute("data-mode", "narrow");
});

test("pins as soon as the combined margins can hold the task panel", async ({ page }) => {
  await page.setViewportSize({ width: 1144, height: 900 });
  await gotoScenario(page, "session-summary-card-wide");
  await expect(page.locator("[data-summary-layout]")).toHaveAttribute("data-summary-layout", "grouped");
  const col = await column(panels(page).first());
  const task = (await page.getByTestId("summary-card").boundingBox())!;
  expect(task.x).toBeGreaterThanOrEqual(col.right + 16);
  await page.setViewportSize({ width: 1143, height: 900 });
  await expect(page.locator("[data-summary-layout]")).toHaveAttribute("data-summary-layout", "popover");
});
