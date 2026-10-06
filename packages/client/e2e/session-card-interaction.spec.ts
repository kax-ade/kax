import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [720, 1280]) {
  test(`a session title's hover panel stays reachable and its text can be copied at ${width}px`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "sidebar-default");
    const row = page.getByRole("button", { name: /^open session Fix the transport race/ });
    await row.getByText("Fix the transport race", { exact: true }).hover();
    const card = page.getByRole("dialog", { name: "details for Fix the transport race", exact: true });
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute("data-side", "right");
    const box = await card.boundingBox();
    // Cross the row's action buttons and the gap to the panel, using real pointer events.
    await page.mouse.move(box!.x + 24, box!.y + 20, { steps: 20 });
    await expect(card).toBeVisible();
    await card.locator("[data-session-card-title]").click({ clickCount: 3 });
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toContain("Fix the transport race");
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("Fix the transport race");
    await expect(card).toBeVisible();
  });
}

test("the session hover panel accepts keyboard focus and returns it on Escape", async ({ page }) => {
  await gotoScenario(page, "sidebar-session-card");
  const row = page.getByRole("button", { name: /^open session Fix the transport race/ });
  await expect(row).toBeFocused();
  const card = page.getByRole("dialog", { name: "details for Fix the transport race", exact: true });
  await expect(card).toBeVisible();
  await expect(row).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(card).toBeFocused();
  await page.mouse.move(700, 600);
  await expect(card).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await expect(row).toBeFocused();
  // Restoring focus must not start another 700ms opening countdown.
  await page.waitForTimeout(800);
  await expect(card).toHaveCount(0);
});

test("the session panel stays open after focus returns to the row and the pointer leaves", async ({ page }) => {
  await gotoScenario(page, "sidebar-session-card");
  const row = page.getByRole("button", { name: /^open session Fix the transport race/ });
  const card = page.getByRole("dialog", { name: "details for Fix the transport race", exact: true });
  await expect(card).toBeVisible();
  await row.hover();
  await page.keyboard.press("ArrowRight");
  await expect(card).toBeFocused();
  await row.focus();
  await expect(row).toBeFocused();
  await page.mouse.move(700, 600);
  await page.waitForTimeout(300);
  await expect(card).toBeVisible();
});
