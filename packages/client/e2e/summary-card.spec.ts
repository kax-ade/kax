/**
 * The session Summary card (#1031) in a real browser: the claims jsdom cannot make, because it lays
 * nothing out — the card pinned beside the text column without overlapping it, the ResizeObserver
 * switching modes as the panel changes width, the popover over the transcript, and two wide panes
 * each keeping their card hidden.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const card = "[data-testid='summary-card']";
const toggle = "[data-testid='summary-toggle']";

test.describe("the Summary card", () => {
  test("is pinned beside the text column in a wide panel, overlapping none of it", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    await expect(page.locator(card)).toHaveAttribute("data-mode", "wide");
    await expect(page.locator(toggle)).toHaveAttribute("aria-expanded", "true");

    const box = (await page.locator(card).boundingBox())!;
    const header = (await page.locator(toggle).boundingBox())!;
    // Top right, below the header.
    expect(box.y).toBeGreaterThanOrEqual(header.y + header.height);
    expect(1440 - (box.x + box.width)).toBeLessThan(24);

    // Every block of the conversation ends left of the card, with room to spare.
    const rights = await page.locator("[role='log'] p, [role='log'] [data-testid='plan-part']").evaluateAll(
      (nodes) => nodes.map((node) => node.getBoundingClientRect().right),
    );
    expect(rights.length).toBeGreaterThan(2);
    for (const right of rights) expect(right).toBeLessThanOrEqual(box.x - 8);

    // No inline plan or agent frame above the composer: the card is the only place they are.
    await expect(page.locator("[data-testid='agent-board'], [data-testid='subagent-strip']")).toHaveCount(0);
    await expect(page.locator(`${card} [data-summary-section]`)).toHaveCount(5);
  });

  test("closes from its own button, hands focus to the toggle, and gives the column its room back", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    const before = await page.locator("[role='log'] p").first().evaluate((node) => node.getBoundingClientRect().right);
    await page.locator("[data-testid='summary-close']").click();
    await expect(page.locator(card)).toHaveCount(0);
    await expect(page.locator(toggle)).toBeFocused();
    await expect(page.locator(toggle)).toHaveAttribute("aria-expanded", "false");
    const after = await page.locator("[role='log'] p").first().evaluate((node) => node.getBoundingClientRect().right);
    expect(after).toBeGreaterThan(before + 200);
  });

  test("follows the panel's own width: hidden below the breakpoint, a popover over the transcript from the toggle", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    await expect(page.locator(card)).toHaveAttribute("data-mode", "wide");

    await page.setViewportSize({ width: 900, height: 900 });
    await expect(page.locator(card)).toHaveCount(0);
    await expect(page.locator(toggle)).toHaveAttribute("data-mode", "narrow");
    await expect(page.locator(toggle)).toHaveAttribute("aria-expanded", "false");

    await page.locator(toggle).click();
    const popover = page.locator(card);
    await expect(popover).toHaveAttribute("data-mode", "narrow");
    await expect(popover).toBeFocused();
    // Over the transcript, not beside it: the two boxes intersect.
    const box = (await popover.boundingBox())!;
    const log = (await page.locator("[role='log']").boundingBox())!;
    expect(box.x).toBeLessThan(log.x + log.width);
    expect(box.y).toBeLessThan(log.y + log.height);

    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await expect(page.locator(toggle)).toBeFocused();

    await page.locator(toggle).click();
    await expect(popover).toBeVisible();
    // A press on the transcript's left edge, well clear of the popover on the right.
    await page.locator("[role='log']").click({ position: { x: 24, y: 200 } });
    await expect(popover).toHaveCount(0);
  });

  test("is hidden in each of two panes side by side, however wide, and each pane opens its own", async ({ page }) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    await gotoScenario(page, "session-summary-card-multi");
    const toggles = page.locator(toggle);
    await expect(toggles).toHaveCount(2);
    await expect(page.locator(card)).toHaveCount(0);
    for (const index of [0, 1]) {
      await expect(toggles.nth(index)).toHaveAttribute("data-mode", "narrow");
      await expect(toggles.nth(index)).toHaveAttribute("aria-expanded", "false");
    }
    // Each pane is above the breakpoint on its own: the second pane is what keeps the cards hidden.
    const widths = await page.locator("[role='log']").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width));
    for (const width of widths) expect(width).toBeGreaterThanOrEqual(1100);

    await toggles.nth(1).click();
    await expect(page.locator(card)).toHaveCount(1);
    await expect(toggles.nth(1)).toHaveAttribute("aria-expanded", "true");
    await expect(toggles.nth(0)).toHaveAttribute("aria-expanded", "false");
  });
});
