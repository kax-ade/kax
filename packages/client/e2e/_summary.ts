import { expect, type Page } from "@playwright/test";

/**
 * Put the chat's Summary card on screen (#1031): already there in a wide panel of its own, one click
 * on the header's list icon anywhere else. Scoped to the chat's own toggle, the first on the page.
 */
export async function openSummaryCard(page: Page): Promise<void> {
  const toggle = page.locator("[data-testid='summary-toggle']").first();
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(page.locator("[data-testid='summary-card']").first()).toBeVisible();
}
